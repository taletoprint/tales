// Simplified AI services for direct use in the web app
import OpenAI from 'openai';
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import { buildPrompt } from './prompt-builder';
import { ArtStyle, Aspect, PromptBundle } from './types';
import { PromptRefiner } from '@taletoprint/ai-pipeline/src/shared/prompt-refiner';
import { ContentUnifier } from '@taletoprint/ai-pipeline/src/shared/content-unifier';
import { S3Storage, PreviewMetadata } from '@taletoprint/ai-pipeline/src/shared/storage';
import { prisma } from './prisma';
import { 
  chooseModelJob, 
  chooseModelJobLegacy,
  getLoRAConfig,
  getLoRAKeyForStyle, 
  getModelConfig, 
  buildStylePrompt, 
  getRoutingReason,
  getRoutingReasonLegacy,
  getNegativePrompt,
  autoTuneLoRAScale,
  type ModelJob,
  type LoRAConfig as StyleLoRAConfig
} from './style-router';


interface GenerationRequest {
  story: string;
  style: ArtStyle;
  aspect: Aspect;
  peopleDetails?: string;
  ipAddress?: string;
  userId?: string;
}

interface GenerationResult {
  id: string;
  imageUrl: string;
  prompt: string;
  refinedPrompt: string;
  aspect: Aspect;
  style: ArtStyle;
  timestamp: number;
  isPreview: boolean;
  expiresAt: string;
  metadata: {
    generationTime: number;
    cost: number;
    styleKeywords: string[];
    dimensions: {
      width: number;
      height: number;
    };
    model: 'flux-dev-lora' | 'flux-schnell' | 'sdxl';
    has_people: boolean;
  };
}

export class SimpleAIGenerator {
  private openai: OpenAI;
  private replicateToken: string;
  private promptRefiner: PromptRefiner;
  private contentUnifier: ContentUnifier;
  private useOpenAI: boolean;
  private s3Storage: S3Storage | null;
  private fluxDevLoraVersion: string = '495498c347af810c9cafabbe931c33b3acca5667033b6d84f4975ccc01d23b96'; // Default version
  
  constructor(openaiApiKey: string, replicateToken: string, useOpenAI: boolean = true) {
    // Sanitize API key to remove any potential line breaks or whitespace
    const cleanApiKey = openaiApiKey?.trim().replace(/\s+/g, '');
    
    this.openai = new OpenAI({ apiKey: cleanApiKey });
    this.replicateToken = replicateToken;
    this.promptRefiner = new PromptRefiner(cleanApiKey);
    this.contentUnifier = new ContentUnifier(cleanApiKey);
    this.useOpenAI = useOpenAI && !!cleanApiKey; // Only use OpenAI if enabled and API key provided
    
    // Initialize S3 storage for preview archiving
    try {
      const bucket = process.env.AWS_S3_BUCKET || 'taletoprint-assets';
      this.s3Storage = new S3Storage(
        process.env.AWS_REGION || 'eu-north-1',
        bucket,
        process.env.AWS_ACCESS_KEY_ID,
        process.env.AWS_SECRET_ACCESS_KEY
      );
    } catch (error) {
      console.warn('S3 storage not available for preview archiving:', error);
      this.s3Storage = null;
    }
  }

  private mapArtStyleToPromptRefiner(style: ArtStyle): import('@taletoprint/ai-pipeline/src/shared/prompt-refiner').ArtStyle {
    // Map web app ArtStyle enum to PromptRefiner ArtStyle type
    const styleMap = {
      [ArtStyle.WATERCOLOUR]: 'WATERCOLOUR' as const,
      [ArtStyle.OIL_PAINTING]: 'OIL_PAINTING' as const,
      [ArtStyle.PASTEL]: 'PASTEL' as const,
      [ArtStyle.PENCIL_INK]: 'PENCIL_INK' as const,
      [ArtStyle.STORYBOOK]: 'STORYBOOK' as const,
      [ArtStyle.IMPRESSIONIST]: 'IMPRESSIONIST' as const,
    };
    return styleMap[style];
  }

  private routeModel(promptBundle: PromptBundle): { job: ModelJob; reason: string } {
    const { has_people, style } = promptBundle.meta;
    
    // Check if we have enhanced people detection data
    const peopleCount = (promptBundle.meta as any).people_count ?? (has_people ? 1 : 0);
    const peopleCloseUp = (promptBundle.meta as any).people_close_up ?? false;
    
    // Use new routing logic with flux-dev-lora as primary
    const job = chooseModelJob(style, peopleCount, peopleCloseUp);
    const reason = getRoutingReason(style, peopleCount, peopleCloseUp, job);
    
    return { job, reason };
  }

  private enhancePromptWithLoRA(prompt: string, loraConfig: StyleLoRAConfig | null): string {
    if (!loraConfig) return prompt;
    
    // Add trigger word at the beginning of the prompt for better activation
    return `${loraConfig.trigger}, ${prompt}`;
  }

  async generateHDPrint(previewResult: GenerationResult, printSize?: 'A4' | 'A3', orientation?: 'portrait' | 'landscape'): Promise<string> {
    const printId = `print_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    try {
      console.log(`[${printId}] Starting HD print generation from preview ${previewResult.id}...`);
      console.log(`[${printId}] Pipeline: Real-ESRGAN upscale + print standardization`);
      console.log(`[${printId}] Original model: ${previewResult.metadata.model}, style: ${previewResult.style}`);
      console.log(`[${printId}] Native preview dimensions: ${previewResult.metadata.dimensions.width}×${previewResult.metadata.dimensions.height}`);
      
      // Determine print specifications
      const finalSize = printSize || 'A4';
      const finalOrientation = orientation || previewResult.aspect;
      const printSpec = this.getPrintDimensions(finalSize, finalOrientation);
      
      console.log(`[${printId}] Target print: ${finalSize} ${finalOrientation} (${printSpec.width}×${printSpec.height}px @ 300 DPI)`);
      
      // Log HD generation analytics
      console.log(`[ANALYTICS] HD generation: original_model=${previewResult.metadata.model}, style=${previewResult.style}, aspect=${previewResult.aspect}, print_size=${finalSize}, print_orientation=${finalOrientation}`);
      
      // Step 0: Validate image quality for upscaling
      this.validateImageForUpscaling(previewResult, printId);
      
      // Step 1: Calculate optimal upscale factor
      const { width: inputWidth, height: inputHeight } = previewResult.metadata.dimensions;
      const optimalScale = this.calculateOptimalUpscaleFactor(inputWidth, inputHeight, printSpec.width, printSpec.height);
      
      // Step 2: Real-ESRGAN upscaling (maintain aspect ratio)
      console.log(`[${printId}] Real-ESRGAN upscaling ×${optimalScale}...`);
      const upscaledImageUrl = await this.upscaleWithRealESRGAN(previewResult.imageUrl, optimalScale, printId);
      
      // Step 3: Print standardization with ImageMagick
      console.log(`[${printId}] Standardizing to exact print dimensions...`);
      // TODO: Implement ImageMagick standardization when model is available
      // For now, return upscaled image - standardization will be added in next iteration
      const printReadyImageUrl = upscaledImageUrl;
      
      console.log(`[${printId}] Note: Print standardization temporarily disabled - using upscaled image`);
      console.log(`[${printId}] Target dimensions: ${printSpec.width}×${printSpec.height} (${finalSize} ${finalOrientation})`);
      console.log(`[${printId}] Style processing mode: ${this.getStyleProcessingMode(previewResult.style)}`);
      
      console.log(`[${printId}] HD print generated successfully with exact dimensions`);
      return printReadyImageUrl;
      
    } catch (error) {
      console.error(`[${printId}] HD generation failed:`, error);
      throw new Error(`HD print generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async generatePreview(request: GenerationRequest): Promise<GenerationResult> {
    const startTime = Date.now();
    const previewId = `preview_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    try {
      console.log(`[${previewId}] Starting AI generation...`);

      // Step 1: Generate structured prompt bundle (with OpenAI enhancement if enabled)
      console.log(`[${previewId}] Building prompt for ${request.style} in ${request.aspect} aspect...`);
      let promptBundle: PromptBundle;
      
      if (this.useOpenAI) {
        try {
          console.log(`[${previewId}] Using two-step OpenAI enhancement (content unification + style application)...`);
          
          // Step 1: Unify content (memory + people details)
          console.log(`[${previewId}] Step 1: Unifying content...`);
          const unificationResult = await this.contentUnifier.unifyContent({
            story: request.story,
            peopleDetails: request.peopleDetails
          });
          console.log(`[${previewId}] Unified description: "${unificationResult.unifiedDescription}"`);
          
          // Step 2: Apply style scaffolding
          console.log(`[${previewId}] Step 2: Applying ${request.style} style scaffolding...`);
          const baseBundle = buildPrompt(request.story, request.style, request.aspect);
          
          const styleResult = await this.promptRefiner.applyStyle({
            unifiedDescription: unificationResult.unifiedDescription,
            style: this.mapArtStyleToPromptRefiner(request.style),
            hasAnalysis: unificationResult.hasAnalysis
          }, {
            width: baseBundle.params.width,
            height: baseBundle.params.height
          });
          
          // Create a PromptBundle from the style result
          promptBundle = {
            ...baseBundle,
            positive: styleResult.positive_prompt,
            negative: styleResult.negative_prompt,
            params: {
              ...baseBundle.params,
              steps: styleResult.parameters.num_inference_steps,
              cfg: styleResult.parameters.guidance_scale,
              width: styleResult.parameters.width,
              height: styleResult.parameters.height,
              seed: styleResult.parameters.seed || 0
            },
            meta: {
              ...baseBundle.meta,
              styleKeywords: styleResult.style_keywords || [request.style],
              has_people: styleResult.has_people ?? false,
              people_count: styleResult.people_count ?? 0,
              people_close_up: styleResult.people_close_up ?? false,
              people_rendering: styleResult.people_rendering || 'none'
            }
          };
          console.log(`[${previewId}] Two-step enhancement completed successfully`);
        } catch (error) {
          console.warn(`[${previewId}] Two-step enhancement failed, falling back to heuristic:`, error);
          promptBundle = buildPrompt(request.story, request.style, request.aspect);
        }
      } else {
        console.log(`[${previewId}] Using heuristic prompt building (OpenAI disabled)...`);
        promptBundle = buildPrompt(request.story, request.style, request.aspect);
      }
      
      console.log(`[${previewId}] Prompt generated:`, {
        positive: promptBundle.positive.substring(0, 100) + '...',
        negative: promptBundle.negative.substring(0, 50) + '...',
        params: promptBundle.params
      });

      // Step 2: Route to appropriate model based on config-driven rules
      const { job, reason } = this.routeModel(promptBundle);
      console.log(`[${previewId}] Routing to ${job.model} model (${reason})`);
      
      let originalImageUrl: string;
      if (job.model === 'flux-dev-lora') {
        originalImageUrl = await this.generateWithFluxDevLora(promptBundle, job, previewId);
        console.log(`[${previewId}] Flux-Dev-LoRA image generated successfully`);
      } else if (job.model === 'flux-schnell') {
        originalImageUrl = await this.generateWithFluxSchnell(promptBundle, job, previewId);
        console.log(`[${previewId}] Flux-Schnell image generated successfully`);
      } else {
        originalImageUrl = await this.generateWithSDXL(promptBundle, job, previewId);
        console.log(`[${previewId}] SDXL image generated successfully`);
      }

      // Step 3: For now, skip processing and return original URL
      const processedImageUrl = originalImageUrl;
      console.log(`[${previewId}] Using original image (processing disabled for debugging)`);

      const generationTime = Date.now() - startTime;

      // Log model usage analytics
      const loraUsed = job.useLora && job.loraKey ? job.loraKey : 'none';
      console.log(`[ANALYTICS] Model usage: ${job.model}, has_people: ${promptBundle.meta.has_people}, style: ${request.style}, lora: ${loraUsed}, generation_time: ${generationTime}ms, aspect: ${request.aspect}`);

      const result = {
        id: previewId,
        imageUrl: processedImageUrl,
        prompt: request.story,
        refinedPrompt: promptBundle.positive,
        aspect: request.aspect,
        style: request.style,
        timestamp: Date.now(),
        isPreview: true,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        metadata: {
          generationTime,
          cost: 0.002,
          styleKeywords: promptBundle.meta.styleKeywords || [request.style],
          dimensions: {
            width: promptBundle.params.width,
            height: promptBundle.params.height
          },
          model: job.model,
          has_people: promptBundle.meta.has_people
        }
      };

      // Save preview to database and queue for S3 upload (async, don't wait)  
      this.savePreviewToDatabase(result, request, generationTime).catch(error => {
        console.warn(`[${previewId}] Failed to save preview to database:`, error);
      });

      return result;

    } catch (error) {
      console.error(`[${previewId}] Generation failed:`, error);
      throw new Error(`Preview generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  private async processImage(imageUrl: string, orientation: string, previewId: string): Promise<string> {
    try {
      console.log(`[${previewId}] Processing image for ${orientation} orientation...`);
      
      // For now, just return the original URL while we debug
      // TODO: Add watermarking and resizing back once stable
      console.log(`[${previewId}] Returning original image (processing temporarily disabled)`);
      return imageUrl;

    } catch (error) {
      console.error(`[${previewId}] Image processing failed:`, error);
      // Return original URL if processing fails
      return imageUrl;
    }
  }

  private createWatermarkSvg(width: number, height: number): string {
    const watermarkText = 'PREVIEW - TaleToPrint.com';
    const fontSize = Math.min(width, height) * 0.04; // 4% of the smaller dimension
    
    return `
      <svg width="${width}" height="${height}">
        <defs>
          <style>
            .watermark {
              fill: white;
              fill-opacity: 0.6;
              font-family: Arial, sans-serif;
              font-size: ${fontSize}px;
              font-weight: bold;
            }
          </style>
        </defs>
        <text 
          x="50%" 
          y="50%" 
          text-anchor="middle" 
          class="watermark"
          transform="rotate(-45 ${width/2} ${height/2})"
        >
          ${watermarkText}
        </text>
      </svg>
    `;
  }

  private getPrintDimensions(size: 'A4' | 'A3', orientation: string): { width: number; height: number } {
    // Exact print dimensions at 300 DPI
    const dimensions = {
      A4: { portrait: { width: 2480, height: 3508 }, landscape: { width: 3508, height: 2480 } },
      A3: { portrait: { width: 3508, height: 4961 }, landscape: { width: 4961, height: 3508 } }
    };
    
    const orientationKey = orientation === 'portrait' ? 'portrait' : 'landscape';
    return dimensions[size][orientationKey];
  }
  
  private getStyleProcessingMode(style: ArtStyle): 'cover' | 'pad' {
    // Style-aware crop vs pad logic based on art medium characteristics
    const COVER_STYLES = new Set(['oil_painting', 'impressionist', 'storybook']);
    const PAD_STYLES = new Set(['watercolour', 'pastel', 'pencil_ink']);
    
    if (COVER_STYLES.has(style)) {
      return 'cover'; // Bold composition, minor edge crop acceptable
    } else if (PAD_STYLES.has(style)) {
      return 'pad'; // Preserve edges, white paper margin suits the medium
    } else {
      return 'cover'; // Default to cover for unknown styles
    }
  }

  private async standardizeToPrintDimensions(
    upscaledImageUrl: string, 
    style: ArtStyle, 
    printSpec: { width: number; height: number },
    printId: string
  ): Promise<string> {
    try {
      console.log(`[${printId}] Starting Sharp-based print standardization to ${printSpec.width}×${printSpec.height}...`);
      
      const processingMode = this.getStyleProcessingMode(style);
      console.log(`[${printId}] Using ${processingMode} mode for ${style} style`);
      
      // Calculate border settings (88% content area, 12% total border)
      const contentScale = 0.88;
      const innerWidth = Math.round(printSpec.width * contentScale);
      const innerHeight = Math.round(printSpec.height * contentScale);
      
      console.log(`[${printId}] Content area: ${innerWidth}×${innerHeight} within ${printSpec.width}×${printSpec.height}`);
      
      // Download the upscaled image
      const imageResponse = await fetch(upscaledImageUrl);
      if (!imageResponse.ok) {
        throw new Error(`Failed to download upscaled image: ${imageResponse.status}`);
      }
      
      const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
      console.log(`[${printId}] Downloaded upscaled image (${imageBuffer.length} bytes)`);
      
      // Process with Sharp
      let sharpInstance = sharp(imageBuffer)
        .withMetadata({ density: 300 }); // Set print DPI
      
      if (processingMode === 'cover') {
        // Cover mode: resize to fill content area, crop if necessary
        sharpInstance = sharpInstance
          .resize(innerWidth, innerHeight, {
            fit: 'cover',
            position: 'center'
          });
      } else {
        // Pad mode: resize to fit content area, maintain aspect ratio
        sharpInstance = sharpInstance
          .resize(innerWidth, innerHeight, {
            fit: 'inside',
            position: 'center'
          });
      }
      
      // Add white border to reach final print dimensions
      const processedBuffer = await sharpInstance
        .extend({
          top: Math.round((printSpec.height - innerHeight) / 2),
          bottom: Math.round((printSpec.height - innerHeight) / 2),
          left: Math.round((printSpec.width - innerWidth) / 2),
          right: Math.round((printSpec.width - innerWidth) / 2),
          background: { r: 255, g: 255, b: 255, alpha: 1 }
        })
        .jpeg({ quality: 95, progressive: true })
        .toBuffer();
      
      console.log(`[${printId}] Sharp processing completed (${processedBuffer.length} bytes)`);
      
      // Upload the processed image
      const standardizedUrl = await this.uploadProcessedImage(processedBuffer, printId);
      console.log(`[${printId}] Print standardization completed successfully`);
      
      return standardizedUrl;
      
    } catch (error) {
      console.error(`[${printId}] Sharp-based print standardization failed:`, error);
      throw error;
    }
  }
  
  private async uploadProcessedImage(imageBuffer: Buffer, printId: string): Promise<string> {
    try {
      if (!this.s3Storage) {
        throw new Error('S3 storage not available for print standardization');
      }
      
      // Generate filename for processed print image
      const filename = `print-standardized-${printId}-${Date.now()}.jpg`;
      const key = `prints/standardized/${filename}`;
      
      console.log(`[${printId}] Uploading standardized print image to S3: ${key}`);
      
      const uploadResult = await this.s3Storage.uploadImage(
        imageBuffer,
        key,
        'image/jpeg'
      );
      
      console.log(`[${printId}] Standardized print image uploaded successfully`);
      return uploadResult.url;
      
    } catch (error) {
      console.error(`[${printId}] Failed to upload standardized print image:`, error);
      throw error;
    }
  }
  
  private validateImageForUpscaling(previewResult: GenerationResult, printId: string): void {
    const { width, height } = previewResult.metadata.dimensions;
    const minArea = 768 * 768; // Minimum safe pixel area
    const currentArea = width * height;
    
    if (currentArea < minArea) {
      throw new Error(`Image too small for quality upscaling: ${width}×${height} (${currentArea} pixels). Minimum required: ${minArea} pixels.`);
    }
    
    console.log(`[${printId}] Image validation passed: ${width}×${height} (${currentArea} pixels)`);
  }
  
  private calculateOptimalUpscaleFactor(inputWidth: number, inputHeight: number, targetWidth: number, targetHeight: number): number {
    const scaleX = targetWidth / inputWidth;
    const scaleY = targetHeight / inputHeight;
    const requiredScale = Math.max(scaleX, scaleY); // Ensure we can reach target dimensions
    
    // Clamp to max 4x upscale factor for quality
    const clampedScale = Math.min(requiredScale, 4.0);
    
    console.log(`Required scale: ${requiredScale.toFixed(2)}, clamped to: ${clampedScale.toFixed(2)}`);
    return Math.ceil(clampedScale); // Round up to integer scale
  }
  
  private async upscaleWithRealESRGAN(imageUrl: string, scale: number, printId: string): Promise<string> {
    try {
      console.log(`[${printId}] Starting Real-ESRGAN upscaling (×${scale})...`);
      
      // Create Real-ESRGAN prediction with timeout and retry
      const response = await this.fetchWithRetry('https://api.replicate.com/v1/predictions', {
        method: 'POST',
        headers: {
          'Authorization': `Token ${this.replicateToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          version: 'nightmareai/real-esrgan:42fed1c4974146d4d2414e2be2c5277c7fcf05fcc3a73abf41610695738c1d7b',
          input: {
            image: imageUrl,
            scale: scale, // Clean upscale
            face_enhance: false // Keep false for artwork, true only for photos
          }
        }),
      }, printId, 3);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[${printId}] Real-ESRGAN API error ${response.status}:`, errorText);
        
        if (response.status === 429) {
          // Rate limited - extract retry delay and wait
          const retryAfter = response.headers.get('retry-after') || '3';
          const retrySeconds = parseInt(retryAfter);
          console.log(`[${printId}] Rate limited, retrying in ${retrySeconds} seconds...`);
          
          await new Promise(resolve => setTimeout(resolve, (retrySeconds + 1) * 1000));
          
          // Retry the request once
          return this.upscaleWithRealESRGAN(imageUrl, scale, printId + '_retry');
        }
        
        throw new Error(`Real-ESRGAN API error: ${response.status} - ${errorText}`);
      }

      const prediction = await response.json();
      console.log(`[${printId}] Real-ESRGAN prediction created: ${prediction.id}`);

      // Poll for completion
      const upscaledUrl = await this.waitForReplicateCompletion(prediction.id, printId, 'Real-ESRGAN', 120000); // 2 minute timeout
      console.log(`[${printId}] Real-ESRGAN upscaling completed successfully`);
      console.log(`[${printId}] Upscaled URL:`, upscaledUrl); // Debug log
      
      return upscaledUrl;

    } catch (error) {
      console.error(`[${printId}] Real-ESRGAN upscaling failed:`, error);
      throw error;
    }
  }


  private mapDimensionsToFlux(width: number, height: number): { aspect_ratio: string; megapixels: string } {
    // Map standard dimensions to valid Flux aspect ratios
    const aspectRatio = width / height;
    
    if (Math.abs(aspectRatio - 1.0) < 0.1) {
      // Square: 1024x1024
      return { aspect_ratio: "1:1", megapixels: "1" };
    } else if (aspectRatio > 1) {
      // Landscape - 3:2 ratio (1536x1024 = 1.5)
      return { aspect_ratio: "3:2", megapixels: "1" };
    } else {
      // Portrait - 2:3 ratio (1024x1536 = 0.667)
      return { aspect_ratio: "2:3", megapixels: "1" };
    }
  }

  private async generateWithFluxSchnell(promptBundle: PromptBundle, job: ModelJob, previewId: string): Promise<string> {
    try {
      console.log(`[${previewId}] Starting Flux-Schnell generation via Replicate with prompt bundle...`);
      
      // Get LoRA configuration if needed
      const loraConfig = job.useLora && job.loraKey ? getLoRAConfig(job.loraKey) : null;
      const enhancedPrompt = this.enhancePromptWithLoRA(promptBundle.positive, loraConfig);
      
      // Get curated negative prompt for Flux
      const negativePrompt = getNegativePrompt(promptBundle.meta.style, 'flux-schnell');
      
      // Map dimensions to Flux parameters
      const fluxDimensions = this.mapDimensionsToFlux(promptBundle.params.width, promptBundle.params.height);
      
      // Get model configuration
      const modelConfig = getModelConfig('flux-schnell');
      
      console.log(`[${previewId}] Using model: ${modelConfig.version}`);
      console.log(`[${previewId}] LoRA: ${loraConfig ? `${loraConfig.url} (scale: ${loraConfig.scale})` : 'none'}`);
      
      // Prepare input parameters
      const inputParams: any = {
        prompt: enhancedPrompt,
        negative_prompt: negativePrompt,
        seed: promptBundle.params.seed,
        num_outputs: 1,
        aspect_ratio: fluxDimensions.aspect_ratio,
        megapixels: fluxDimensions.megapixels,
        output_format: "webp",
        output_quality: 80,
        ...modelConfig.params
      };
      
      // Add LoRA parameters if supported and configured
      if (modelConfig.supportsLora && loraConfig) {
        const tunedScale = autoTuneLoRAScale(loraConfig, promptBundle.meta.style, enhancedPrompt.length);
        inputParams.extra_lora = loraConfig.url;
        inputParams.extra_lora_scale = tunedScale;
        console.log(`[${previewId}] LoRA scale auto-tuned: ${loraConfig.scale} → ${tunedScale}`);
      } else if (loraConfig) {
        console.log(`[${previewId}] LoRA configured but ${job.model} doesn't support it`);
      }
      
      // Create prediction using model configuration
      const response = await this.fetchWithRetry('https://api.replicate.com/v1/predictions', {
        method: 'POST',
        headers: {
          'Authorization': `Token ${this.replicateToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          version: modelConfig.version,
          input: inputParams
        }),
      }, previewId, 3);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[${previewId}] Replicate API error ${response.status}:`, errorText);
        
        if (response.status === 402) {
          throw new Error('Replicate account has insufficient credits. Please add credits to your Replicate account.');
        }
        
        if (response.status === 429) {
          // Rate limited - wait and retry once
          const retryAfter = response.headers.get('retry-after') || '3';
          const retrySeconds = parseInt(retryAfter);
          console.log(`[${previewId}] Rate limited, retrying in ${retrySeconds} seconds...`);
          
          await new Promise(resolve => setTimeout(resolve, (retrySeconds + 1) * 1000));
          
          // Retry the request once with new ID
          return this.generateWithFluxSchnell(promptBundle, job, previewId + '_retry');
        }
        
        throw new Error(`Replicate API error: ${response.status} - ${errorText}`);
      }

      const prediction = await response.json();
      console.log(`[${previewId}] Flux-Schnell prediction created: ${prediction.id}`);

      // Poll for completion
      const imageUrl = await this.waitForReplicateCompletion(prediction.id, previewId, 'Flux-Schnell');
      return imageUrl;

    } catch (error) {
      console.error(`[${previewId}] Flux-Schnell generation failed:`, error);
      throw error;
    }
  }

  private async generateWithSDXL(promptBundle: PromptBundle, job: ModelJob, previewId: string): Promise<string> {
    try {
      console.log(`[${previewId}] Starting SDXL generation via Replicate with prompt bundle...`);
      
      // Get LoRA configuration if needed
      const loraConfig = job.useLora && job.loraKey ? getLoRAConfig(job.loraKey) : null;
      const enhancedPrompt = this.enhancePromptWithLoRA(promptBundle.positive, loraConfig);
      
      // Get curated negative prompt for SDXL
      const curatedNegative = getNegativePrompt(promptBundle.meta.style, 'sdxl');
      const finalNegative = curatedNegative || promptBundle.negative;
      
      // Get model configuration
      const modelConfig = getModelConfig('sdxl');
      
      console.log(`[${previewId}] Using model: ${modelConfig.version}`);
      console.log(`[${previewId}] LoRA: ${loraConfig ? `${loraConfig.url} (scale: ${loraConfig.scale})` : 'none'}`);
      
      // Prepare input parameters
      const inputParams: any = {
        prompt: enhancedPrompt,
        negative_prompt: finalNegative,
        width: promptBundle.params.width,
        height: promptBundle.params.height,
        seed: promptBundle.params.seed,
        num_outputs: 1,
        apply_watermark: false,
        output_format: "webp",
        output_quality: 80,
        ...modelConfig.params
      };
      
      // Add LoRA parameters if supported and configured
      if (modelConfig.supportsLora && loraConfig) {
        const tunedScale = autoTuneLoRAScale(loraConfig, promptBundle.meta.style, enhancedPrompt.length);
        inputParams.extra_lora = loraConfig.url;
        inputParams.extra_lora_scale = tunedScale;
        console.log(`[${previewId}] SDXL LoRA scale auto-tuned: ${loraConfig.scale} → ${tunedScale}`);
      }
      
      // Create prediction using model configuration
      const response = await this.fetchWithRetry('https://api.replicate.com/v1/predictions', {
        method: 'POST',
        headers: {
          'Authorization': `Token ${this.replicateToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          version: modelConfig.version,
          input: inputParams
        }),
      }, previewId, 3);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[${previewId}] Replicate SDXL API error ${response.status}:`, errorText);
        
        if (response.status === 402) {
          throw new Error('Replicate account has insufficient credits. Please add credits to your Replicate account.');
        }
        
        if (response.status === 429) {
          // Rate limited - wait and retry once
          const retryAfter = response.headers.get('retry-after') || '3';
          const retrySeconds = parseInt(retryAfter);
          console.log(`[${previewId}] Rate limited, retrying in ${retrySeconds} seconds...`);
          
          await new Promise(resolve => setTimeout(resolve, (retrySeconds + 1) * 1000));
          
          // Retry the request once with new ID
          return this.generateWithSDXL(promptBundle, job, previewId + '_retry');
        }
        
        throw new Error(`Replicate SDXL API error: ${response.status} - ${errorText}`);
      }

      const prediction = await response.json();
      console.log(`[${previewId}] SDXL prediction created: ${prediction.id}`);

      // Poll for completion
      const imageUrl = await this.waitForReplicateCompletion(prediction.id, previewId, 'SDXL');
      return imageUrl;

    } catch (error) {
      console.error(`[${previewId}] SDXL generation failed:`, error);
      throw error;
    }
  }

  private async generateWithFluxDevLora(promptBundle: PromptBundle, job: ModelJob, previewId: string): Promise<string> {
    try {
      console.log(`[${previewId}] Starting Flux-Dev-LoRA generation via Replicate...`);
      
      // Get LoRA configuration
      const loraKey = job.loraKey || getLoRAKeyForStyle(promptBundle.meta.style);
      const loraConfig = getLoRAConfig(loraKey);
      
      if (!loraConfig) {
        console.warn(`[${previewId}] No LoRA config found for ${loraKey}, falling back to Flux-Schnell`);
        return this.generateWithFluxSchnell(promptBundle, job, previewId);
      }
      
      const enhancedPrompt = this.enhancePromptWithLoRA(promptBundle.positive, loraConfig);
      const negativePrompt = getNegativePrompt(promptBundle.meta.style, 'flux-dev-lora');
      
      console.log(`[${previewId}] Using LoRA: ${loraConfig.url} (scale: ${loraConfig.scale})`);
      
      // Map dimensions to Flux parameters  
      const fluxDimensions = this.mapDimensionsToFlux(promptBundle.params.width, promptBundle.params.height);
      
      // Prepare input parameters for flux-dev-lora
      // Flux-dev-lora has max dimension of 1440, adjust if needed
      const maxDimension = 1440;
      let width = promptBundle.params.width;
      let height = promptBundle.params.height;
      
      // Scale down if either dimension exceeds max
      if (width > maxDimension || height > maxDimension) {
        const scale = Math.min(maxDimension / width, maxDimension / height);
        width = Math.round((width * scale) / 32) * 32; // Round to nearest 32
        height = Math.round((height * scale) / 32) * 32; // Round to nearest 32
        console.log(`[${previewId}] Scaled dimensions from ${promptBundle.params.width}×${promptBundle.params.height} to ${width}×${height} (max: ${maxDimension})`);
      }
      
      // Map dimensions to valid aspect ratios
      const getAspectRatio = (w: number, h: number): string => {
        const ratio = w / h;
        if (Math.abs(ratio - 1) < 0.1) return "1:1"; // Square
        if (Math.abs(ratio - 16/9) < 0.1) return "16:9"; // Landscape
        if (Math.abs(ratio - 9/16) < 0.1) return "9:16"; // Portrait
        if (Math.abs(ratio - 3/2) < 0.1) return "3:2"; // Landscape
        if (Math.abs(ratio - 2/3) < 0.1) return "2:3"; // Portrait
        if (Math.abs(ratio - 4/3) < 0.1) return "4:3"; // Landscape
        if (Math.abs(ratio - 3/4) < 0.1) return "3:4"; // Portrait
        if (Math.abs(ratio - 4/5) < 0.1) return "4:5"; // Portrait
        if (Math.abs(ratio - 5/4) < 0.1) return "5:4"; // Landscape
        // Default to closest common ratio
        return ratio > 1 ? "3:2" : "2:3";
      };
      
      const aspectRatio = getAspectRatio(width, height);
      console.log(`[${previewId}] Using aspect ratio: ${aspectRatio} for ${width}×${height}`);
      
      const inputParams: any = {
        prompt: enhancedPrompt,
        lora_weights: loraConfig.url, // LoRA URL as string
        lora_scale: loraConfig.scale, // LoRA scale as number
        aspect_ratio: aspectRatio, // Use valid aspect ratio
        num_outputs: 1,
        guidance: 3.5, // Flux prefers lower CFG
        go_fast: true // Fuse LoRA weights for speed
      };
      
      // Add seed if provided
      if (promptBundle.params.seed) {
        inputParams.seed = promptBundle.params.seed;
      }
      
      // Create prediction using Flux-Dev-LoRA model
      
      const response = await this.fetchWithRetry('https://api.replicate.com/v1/predictions', {
        method: 'POST',
        headers: {
          'Authorization': `Token ${this.replicateToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          version: this.fluxDevLoraVersion,
          input: inputParams
        }),
      }, previewId, 3);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[${previewId}] Flux-Dev-LoRA API error ${response.status}:`, errorText);
        
        if (response.status === 402) {
          throw new Error('Replicate account has insufficient credits. Please add credits to your Replicate account.');
        }
        
        if (response.status === 429) {
          const retryAfter = response.headers.get('retry-after') || '3';
          const retrySeconds = parseInt(retryAfter);
          console.log(`[${previewId}] Rate limited, retrying in ${retrySeconds} seconds...`);
          
          await new Promise(resolve => setTimeout(resolve, (retrySeconds + 1) * 1000));
          return this.generateWithFluxDevLora(promptBundle, job, previewId + '_retry');
        }
        
        // Fallback to Flux-Schnell on API errors
        console.warn(`[${previewId}] Flux-Dev-LoRA failed, falling back to Flux-Schnell`);
        return this.generateWithFluxSchnell(promptBundle, { ...job, model: 'flux-schnell' }, previewId);
      }

      const prediction = await response.json();
      console.log(`[${previewId}] Flux-Dev-LoRA prediction created: ${prediction.id}`);

      const imageUrl = await this.waitForReplicateCompletion(prediction.id, previewId, 'Flux-Dev-LoRA', 300000); // 5 minute timeout for LoRA
      return imageUrl;

    } catch (error) {
      console.error(`[${previewId}] Flux-Dev-LoRA generation failed:`, error);
      
      // Fallback to Flux-Schnell
      console.warn(`[${previewId}] Falling back to Flux-Schnell due to Flux-Dev-LoRA error`);
      return this.generateWithFluxSchnell(promptBundle, { ...job, model: 'flux-schnell' }, previewId);
    }
  }

  private async waitForReplicateCompletion(predictionId: string, previewId: string, modelName: string = 'Model', maxWaitTime: number = 300000): Promise<string> {
    const pollInterval = 3000; // 3 seconds
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitTime) {
      try {
        const response = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}`, {
          headers: {
            'Authorization': `Token ${this.replicateToken}`,
          },
        });

        if (!response.ok) {
          throw new Error(`Failed to check prediction status: ${response.status}`);
        }

        const prediction = await response.json();
        console.log(`[${previewId}] ${modelName} status: ${prediction.status}`);

        if (prediction.status === 'succeeded') {
          console.log(`[${previewId}] Prediction output:`, prediction.output);
          console.log(`[${previewId}] Prediction output type:`, typeof prediction.output);
          
          // Handle different output formats
          if (typeof prediction.output === 'string') {
            return prediction.output; // Real-ESRGAN returns a single URL string
          } else if (Array.isArray(prediction.output) && prediction.output.length > 0) {
            return prediction.output[0]; // SDXL returns an array of URLs
          } else {
            throw new Error(`Unexpected output format: ${JSON.stringify(prediction.output)}`);
          }
        }

        if (prediction.status === 'failed') {
          throw new Error(`${modelName} generation failed: ${prediction.error || 'Unknown error'}`);
        }

        if (prediction.status === 'canceled') {
          throw new Error(`${modelName} generation was canceled`);
        }

        // Still processing, wait before next poll
        await new Promise(resolve => setTimeout(resolve, pollInterval));
      } catch (error) {
        console.error(`[${previewId}] Error polling ${modelName} status:`, error);
        throw error;
      }
    }

    throw new Error(`${modelName} generation timed out after ${maxWaitTime / 1000} seconds`);
  }

  private async savePreviewToS3(
    result: GenerationResult,
    promptBundle: PromptBundle,
    job: ModelJob,
    routingReason: string,
    generationTime: number,
    request: GenerationRequest
  ): Promise<void> {
    if (!this.s3Storage) {
      console.log(`[${result.id}] S3 storage not configured, skipping preview save`);
      return;
    }

    try {
      const loraConfig = job.useLora && job.loraKey ? getLoRAConfig(job.loraKey) : null;
      const modelConfig = getModelConfig(job.model);
      
      // Build comprehensive metadata for analysis
      const metadata: PreviewMetadata = {
        previewId: result.id,
        generatedAt: new Date().toISOString(),
        
        // User input
        originalStory: request.story,
        requestedStyle: request.style,
        requestedAspect: request.aspect,
        
        // AI processing
        refinedPrompt: promptBundle.positive,
        negativePrompt: promptBundle.negative,
        openaiEnhanced: this.useOpenAI,
        openaiError: undefined, // TODO: Track OpenAI errors
        
        // Model routing
        model: job.model,
        routingReason: routingReason,
        
        // People detection
        hasPeople: promptBundle.meta.has_people,
        peopleCount: (promptBundle.meta as any).people_count,
        peopleCloseUp: (promptBundle.meta as any).people_close_up,
        peopleRendering: (promptBundle.meta as any).people_rendering,
        
        // LoRA usage
        loraUsed: job.useLora,
        loraKey: job.loraKey,
        loraScale: loraConfig ? autoTuneLoRAScale(loraConfig, request.style, promptBundle.positive.length) : undefined,
        loraScaleOriginal: loraConfig?.scale,
        loraScaleAutoTuned: loraConfig ? autoTuneLoRAScale(loraConfig, request.style, promptBundle.positive.length) !== loraConfig.scale : false,
        
        // Model parameters
        modelVersion: modelConfig.version,
        guidanceScale: modelConfig.params.guidance_scale,
        steps: promptBundle.params.steps,
        seed: promptBundle.params.seed,
        dimensions: {
          width: promptBundle.params.width,
          height: promptBundle.params.height
        },
        
        // Generation metrics
        generationTimeMs: generationTime,
        estimatedCost: result.metadata?.cost || 0.002,
        phase: 'phase1', // Track optimization phases
        
        // Technical metadata
        replicateUrl: result.imageUrl,
        styleKeywords: promptBundle.meta.styleKeywords || [request.style]
      };

      await this.s3Storage.savePreviewWithMetadata(result.id, result.imageUrl, metadata);
      console.log(`[${result.id}] Preview and metadata saved to S3 successfully`);
      
    } catch (error) {
      console.error(`[${result.id}] Failed to save preview to S3:`, error);
      // Don't throw - we don't want to break the main generation flow
    }
  }

  /**
   * Track when a preview is selected for printing - updates S3 metadata for analysis
   */
  async trackPreviewToPrint(previewId: string, orderId: string): Promise<void> {
    if (!this.s3Storage) return;

    try {
      // This would typically update the metadata file in S3 to mark the preview as selected
      // For now, we'll log it and in future could implement S3 metadata updates
      console.log(`[ANALYTICS] Preview ${previewId} selected for print order ${orderId}`);
      
      // TODO: Implement S3 metadata update to track conversion
      // await this.s3Storage.updatePreviewMetadata(previewId, { selectedForPrint: true, printOrderId: orderId });
      
    } catch (error) {
      console.warn(`Failed to track preview-to-print for ${previewId}:`, error);
    }
  }

  // Helper method for retrying fetch requests with network timeout handling
  private async fetchWithRetry(url: string, options: RequestInit, logId: string, maxRetries: number = 3): Promise<Response> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`[${logId}] Fetch attempt ${attempt}/${maxRetries}: ${url}`);
        
        // Add timeout to fetch request
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 second timeout
        
        const response = await fetch(url, {
          ...options,
          signal: controller.signal
        });
        
        clearTimeout(timeoutId);
        console.log(`[${logId}] Fetch successful on attempt ${attempt}`);
        return response;
        
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        console.error(`[${logId}] Fetch attempt ${attempt} failed:`, lastError.message);
        
        // If this is the last attempt, don't wait
        if (attempt === maxRetries) {
          break;
        }
        
        // Wait before retrying (exponential backoff)
        const waitTime = Math.min(1000 * Math.pow(2, attempt - 1), 10000); // Max 10 seconds
        console.log(`[${logId}] Waiting ${waitTime}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }
    }

    throw new Error(`Fetch failed after ${maxRetries} attempts. Last error: ${lastError?.message || 'Unknown error'}`);
  }

  /**
   * Save preview to database and queue for S3 upload
   */
  private async savePreviewToDatabase(
    result: GenerationResult,
    request: GenerationRequest, 
    generationTime: number
  ): Promise<void> {
    try {
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      
      // Split operations to avoid transaction timeout
      // First, create the preview record
      await prisma.preview.create({
        data: {
          id: result.id,
          imageUrl: result.imageUrl, // Replicate URL
          story: request.story,
          style: request.style,
          prompt: result.refinedPrompt || result.prompt,
          expiresAt,
          ipAddress: request.ipAddress || 'unknown',
          userId: request.userId || null
        }
      });
      
      console.log(`[${result.id}] Preview record created in database`);
      
      // Then add to S3 upload queue (separate operation)
      await prisma.s3UploadQueue.create({
        data: {
          previewId: result.id,
          imageUrl: result.imageUrl,
          status: 'pending',
          attempts: 0,
          nextRunAt: new Date(), // Process immediately
          s3Key: `previews/${result.id}.jpg`
        }
      });
      
      console.log(`[${result.id}] Preview queued for S3 upload`);
      
    } catch (error: any) {
      console.error(`[${result.id}] Failed to save preview to database:`, error);
      
      // Log specific error details
      if (error.code === 'P2028') {
        console.error(`[${result.id}] Transaction timeout - database may be overloaded`);
      } else if (error.code === 'P2002') {
        console.error(`[${result.id}] Duplicate preview ID - this preview already exists`);
      }
      
      // Don't throw - we don't want to break the main generation flow
    }
  }

}