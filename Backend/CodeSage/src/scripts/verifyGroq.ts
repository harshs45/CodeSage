import 'dotenv/config';
import Groq, { APIError } from 'groq-sdk';

function formatSafeError(err: unknown): string {
  if (err instanceof APIError) {
    const status = err.status !== undefined ? `HTTP ${err.status}` : 'APIError';
    return `${status}: ${err.message}`;
  }
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return 'Unknown error';
}

async function main(): Promise<void> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  const model = process.env.GROQ_MODEL?.trim();

  if (!apiKey) {
    console.error('ERROR: GROQ_API_KEY is missing or empty.');
    process.exitCode = 1;
    return;
  }
  if (!model) {
    console.error('ERROR: GROQ_MODEL is missing or empty.');
    process.exitCode = 1;
    return;
  }

  console.log(`Verifying Groq configuration for model: ${model}`);
  const groq = new Groq({ apiKey, timeout: 30000, maxRetries: 0 });

  // 1. List models available to this API key
  let modelIds: string[] = [];
  try {
    const modelsResponse = await groq.models.list();
    modelIds = modelsResponse.data.map((m) => m.id).sort();
    console.log(`Available models (${modelIds.length}): ${modelIds.join(', ')}`);
  } catch (err) {
    console.error(`FAILED listing models: ${formatSafeError(err)}`);
    process.exitCode = 1;
    return;
  }

  // 2. Confirm configured GROQ_MODEL appears in the list
  const modelFound = modelIds.includes(model);
  if (!modelFound) {
    console.error(`FAILED: Configured GROQ_MODEL "${model}" was NOT found in the available models list.`);
    process.exitCode = 1;
    return;
  }
  console.log(`OK: Configured GROQ_MODEL "${model}" is present in the models list.`);

  // 3. Minimal chat completion
  try {
    const basicCompletion = await groq.chat.completions.create({
      model,
      temperature: 0,
      max_completion_tokens: 256,
      messages: [
        { role: 'system', content: 'Reply concisely.' },
        { role: 'user', content: 'Respond with the single word OK.' },
      ],
    });
    const choice = basicCompletion.choices[0];
    const content = choice?.message?.content?.trim() ?? '';
    const finishReason = choice?.finish_reason ?? 'unknown';
    if (!content) {
      console.error(`FAILED: Minimal completion returned empty content (finish_reason=${finishReason}).`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `OK: Minimal completion succeeded (finish_reason=${finishReason}, tokens=${basicCompletion.usage?.total_tokens ?? 'n/a'}).`
    );
  } catch (err) {
    console.error(`FAILED minimal completion for "${model}": ${formatSafeError(err)}`);
    process.exitCode = 1;
    return;
  }

  // 4. Probe JSON mode support (response_format: { type: 'json_object' })
  try {
    const jsonCompletion = await groq.chat.completions.create({
      model,
      temperature: 0,
      max_completion_tokens: 256,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Return a JSON object with a single boolean field "ok": true.' },
        { role: 'user', content: 'Return {"ok": true}' },
      ],
    });
    const choice = jsonCompletion.choices[0];
    const raw = choice?.message?.content?.trim() ?? '';
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      console.log(`JSON Mode: SUPPORTED (finish_reason=${choice?.finish_reason ?? 'unknown'}).`);
    } else {
      console.log('JSON Mode: UNEXPECTED SHAPE (returned valid JSON, but not an object).');
    }
  } catch (err) {
    console.log(`JSON Mode: NOT SUPPORTED or failed (${formatSafeError(err)}).`);
    console.log('Tip: Set GROQ_USE_JSON_MODE=false in your environment to use prompt-based JSON with strict validation.');
  }

  console.log('Groq verification completed successfully.');
}

void main();
