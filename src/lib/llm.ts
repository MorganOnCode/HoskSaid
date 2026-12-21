import OpenAI from 'openai';
import { decodeEntities, mapLimit, splitForCleaning } from './ingest-utils';

let openaiClient: OpenAI | null = null;

export function getClient(): OpenAI {
    if (!openaiClient) {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) {
            throw new Error('OPENAI_API_KEY environment variable is not set');
        }
        openaiClient = new OpenAI({ apiKey });
    }
    return openaiClient;
}

// ~3k tokens in per piece, so the cleaned output always fits under max_tokens.
// (The old 30k-character pieces needed ~7k output tokens against a 4k cap, and
// the cut-off text was silently lost.)
const CLEAN_PIECE_CHARS = 12000;
const CLEAN_CONCURRENCY = 4;
// A cleaned piece shorter than this share of its input lost content (filler
// removal alone takes ~10%); the raw piece is kept instead.
const MIN_CLEAN_RATIO = 0.6;

const CLEAN_PROMPT = `You are a transcript editor. Clean up the following transcript text:
- Fix grammar and punctuation
- Remove filler words (um, uh, like, you know) when excessive
- Format into readable paragraphs
- Preserve the original meaning and speaker's voice
- Do NOT add content that wasn't in the original
- Do NOT remove substantive content
- Keep technical terms and names exactly as spoken (Cardano, Ouroboros, Plutus, Midnight, Hydra, Mithril, IOG, Voltaire, ...)
- The text may start or end mid-sentence: leave those edges as they are

Return only the cleaned transcript, no explanations.`;

/**
 * Clean and format a raw transcript: fixes grammar and punctuation and formats
 * paragraphs. Never drops text: pieces that come back truncated are kept raw.
 */
export async function cleanTranscript(rawText: string): Promise<string> {
    const client = getClient();
    const pieces = splitForCleaning(decodeEntities(rawText), CLEAN_PIECE_CHARS);
    let keptRaw = 0;

    const cleaned = await mapLimit(pieces, CLEAN_CONCURRENCY, async (piece) => {
        const response = await client.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
                { role: 'system', content: CLEAN_PROMPT },
                { role: 'user', content: piece },
            ],
            temperature: 0.3,
            max_tokens: 8000,
        });
        const choice = response.choices[0];
        const out = (choice?.message.content || '').trim();
        if (choice?.finish_reason !== 'stop' || out.length < piece.length * MIN_CLEAN_RATIO) {
            keptRaw++;
            return piece;
        }
        return out;
    });

    if (keptRaw) console.log(`   ⚠️  ${keptRaw}/${pieces.length} transcript piece(s) kept raw (cleaner output was cut short)`);
    return cleaned.join('\n\n');
}

/**
 * Generate a concise bullet-point summary of the transcript
 */
export async function generateSummary(text: string): Promise<string> {
    const client = getClient();

    // Truncate if too long
    // gpt-4o-mini reads 128k tokens; 300k chars (~75k tokens) covers a multi-hour stream.
    const maxLength = 300000;
    const truncatedText = text.length > maxLength ? text.slice(0, maxLength) + '...' : text;

    const response = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
            {
                role: 'system',
                content: `You are a content summarizer. Create a concise bullet-point summary of this video transcript.

Guidelines:
- Use 5-10 bullet points
- Focus on key topics, announcements, and insights
- Include any specific names, projects, or technical terms mentioned
- Be factual and objective
- Format each bullet point on its own line starting with "• "

Return only the bullet points, no introduction or conclusion.`,
            },
            {
                role: 'user',
                content: truncatedText,
            },
        ],
        temperature: 0.3,
        max_tokens: 1000,
    });

    return response.choices[0].message.content || '';
}

/**
 * Generate 5-10 relevant tags for the content
 */
export async function generateTags(text: string): Promise<string[]> {
    const client = getClient();

    // Truncate if too long
    const maxLength = 120000;
    const truncatedText = text.length > maxLength ? text.slice(0, maxLength) + '...' : text;

    const response = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
            {
                role: 'system',
                content: `You are a content tagger. Generate 5-10 relevant tags for this video transcript.

Guidelines:
- Tags should be Title Case (e.g. "Smart Contracts", NOT "smart contracts")
- Tags should be short (1-3 words)
- Focus on specific names, projects, and distinct topics
- Avoid generic terms like "blockchain", "crypto", "video", "update"
- Return as a JSON array of strings

Example output: ["Cardano", "Governance", "Voltaire", "Smart Contracts", "Hydra Head"]`,
            },
            {
                role: 'user',
                content: truncatedText,
            },
        ],
        temperature: 0.3,
        max_tokens: 200,
        response_format: { type: 'json_object' },
    });

    try {
        const content = response.choices[0].message.content || '{"tags": []}';
        const parsed = JSON.parse(content);
        return Array.isArray(parsed.tags) ? parsed.tags : [];
    } catch {
        console.error('Failed to parse tags response');
        return [];
    }
}

/**
 * Process a transcript through the full LLM pipeline
 */
export async function processTranscript(rawText: string): Promise<{
    cleanedText: string;
    summary: string;
    tags: string[];
}> {
    // Run cleaning first (summary and tags need cleaned text)
    const cleanedText = await cleanTranscript(rawText);

    // Run summary and tags in parallel
    const [summary, tags] = await Promise.all([
        generateSummary(cleanedText),
        generateTags(cleanedText),
    ]);

    return { cleanedText, summary, tags };
}

/**
 * Generate a vector embedding for the given text using OpenAI text-embedding-3-small
 * Dimensions: 1536
 */
export async function generateEmbedding(text: string): Promise<number[]> {
    const client = getClient();

    // Cleanup text to remove newlines/excess whitespace which can affect embeddings
    const cleanText = text.replace(/\n/g, ' ').trim();

    if (!cleanText) return [];

    const response = await client.embeddings.create({
        model: 'text-embedding-3-small',
        input: cleanText,
        dimensions: 1536
    });

    return response.data[0].embedding;
}

/**
 * Embed many texts in one request (the API takes up to 2,048 inputs). Returns
 * vectors in input order. Callers batch to ~100 to keep requests small.
 */
export async function generateEmbeddings(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const client = getClient();
    const response = await client.embeddings.create({
        model: 'text-embedding-3-small',
        input: texts.map((t) => t.replace(/\s+/g, ' ').trim() || ' '),
        dimensions: 1536,
    });
    return [...response.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
}
