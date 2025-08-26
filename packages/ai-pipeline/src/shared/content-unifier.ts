import OpenAI from 'openai';

export interface ContentUnificationRequest {
  story: string;
  peopleDetails?: string;
}

export interface ContentUnificationResult {
  unifiedDescription: string;
  hasAnalysis: {
    hasPeople: boolean;
    peopleCount: number;
    requiresCloseUp: boolean;
  };
}

export class ContentUnifier {
  private openai: OpenAI;

  constructor(apiKey: string) {
    this.openai = new OpenAI({
      apiKey: apiKey,
    });
  }

  async unifyContent(request: ContentUnificationRequest): Promise<ContentUnificationResult> {
    const systemPrompt = `You are a content unifier for an AI art generation system. Your job is to take a user's memory and optional extra details about people, then create a single clear visual description.

RULES:
- Combine the memory and extra details into one coherent description
- Keep ALL details the user provides - do not invent new ones
- Resolve pronouns into clear roles (e.g., "Nan" → "grandmother", "he/she" → specific relationship)
- Use concrete visual language (objects, settings, actions, moods)
- Maximum 2 sentences
- Do NOT add art style language (no "watercolor", "brushstrokes", "oil painting", etc.)
- Do NOT add camera terms (no "close-up", "wide shot", "portrait", etc.)

EXAMPLES:

Input: Memory: "Baking scones with Nan on a rainy Sunday, radio humming"
       Extra details: "Nan: silver curls, glasses, floral apron. I'm 8, messy fringe, blue cardigan"
Output: "A cosy kitchen scene on a rainy Sunday, a grandmother with silver curls, glasses, and a floral apron bakes scones with her eight-year-old grandchild wearing a blue cardigan and messy fringe. The radio hums softly in the background."

Input: Memory: "Playing in the garden with my sister, picking flowers"
       Extra details: "Sister is 12, blonde pigtails, red dress. Garden has roses and daisies"
Output: "Two children play in a blooming garden, a twelve-year-old girl with blonde pigtails in a red dress picks flowers with her younger sibling among roses and daisies."

Return your response as JSON:
{
  "unified_description": "your unified description here",
  "analysis": {
    "has_people": true/false,
    "people_count": number,
    "requires_closeup": true/false
  }
}`;

    const userPrompt = request.peopleDetails 
      ? `Memory: "${request.story}"\n\nExtra details: "${request.peopleDetails}"`
      : `Memory: "${request.story}"`;

    try {
      const response = await this.openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.3, // Lower temperature for more consistent unification
        max_tokens: 200,
        response_format: { type: 'json_object' }
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error('No response from OpenAI');
      }

      const result = JSON.parse(content);
      
      return {
        unifiedDescription: result.unified_description,
        hasAnalysis: {
          hasPeople: result.analysis.has_people,
          peopleCount: result.analysis.people_count,
          requiresCloseUp: result.analysis.requires_closeup
        }
      };

    } catch (error: any) {
      console.error('Error unifying content:', error);
      
      // Fallback to simple concatenation if OpenAI fails
      const fallbackDescription = request.peopleDetails 
        ? `${request.story}. ${request.peopleDetails}`
        : request.story;

      const peopleAnalysis = this.analyzePeopleInContent(fallbackDescription);

      return {
        unifiedDescription: fallbackDescription,
        hasAnalysis: {
          hasPeople: peopleAnalysis.hasPeople,
          peopleCount: peopleAnalysis.peopleCount,
          requiresCloseUp: peopleAnalysis.requiresCloseUp
        }
      };
    }
  }

  private analyzePeopleInContent(content: string): { hasPeople: boolean; peopleCount: number; requiresCloseUp: boolean } {
    const lowerContent = content.toLowerCase();
    
    // People keywords
    const singlePersonKeywords = ['i ', 'me ', 'my ', 'myself'];
    const multiplePersonKeywords = [
      'family', 'we ', 'us ', 'our ', 'people', 'crowd', 'group', 'together',
      'friends', 'children', 'wedding', 'birthday', 'celebration'
    ];
    const anyPersonKeywords = [
      'mother', 'father', 'parent', 'child', 'grandma', 'grandpa', 'grandmother', 'grandfather',
      'mum', 'dad', 'mom', 'sister', 'brother', 'uncle', 'aunt', 'cousin', 'friend',
      'face', 'faces', 'hands', 'smile', 'smiling', 'laughing', 'crying',
      'man', 'woman', 'boy', 'girl', 'baby', 'person'
    ];
    
    const closeUpKeywords = ['portrait', 'face', 'expression', 'smile', 'eyes', 'looking'];
    
    let peopleCount = 0;
    const hasSingle = singlePersonKeywords.some(keyword => lowerContent.includes(keyword));
    const hasMultiple = multiplePersonKeywords.some(keyword => lowerContent.includes(keyword));
    const hasAny = anyPersonKeywords.some(keyword => lowerContent.includes(keyword));
    const hasCloseUp = closeUpKeywords.some(keyword => lowerContent.includes(keyword));
    
    if (hasMultiple) {
      peopleCount = 3; // Assume multiple people
    } else if (hasSingle || hasAny) {
      peopleCount = 1;
    }
    
    return {
      hasPeople: peopleCount > 0,
      peopleCount,
      requiresCloseUp: hasCloseUp || peopleCount >= 3
    };
  }
}