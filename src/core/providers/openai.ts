import { toBase64 } from '../bytes';
import type { AudioInput, ModelRequest, ModelResult, Provider, Role, SpeakInput, TextInput } from '../kernel/models';

const EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'mp4',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

/**
 * OpenAI behind the provider interface. The rest of the runtime never sees
 * anything OpenAI-specific; swapping or adding a provider is one more file
 * like this plus a line in config/models.json.
 */
export function openaiProvider(opts: { apiKey?: () => string | undefined; baseUrl?: string } = {}): Provider {
  const base = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  // The key is looked up on every call so it can be supplied while running.
  const headers = () => {
    const key = opts.apiKey?.();
    if (!key) throw new Error('No OpenAI API key has been set up yet.');
    return { Authorization: `Bearer ${key}` };
  };

  async function fail(res: Response): Promise<never> {
    const body = await res.text();
    let message = body.slice(0, 300);
    try {
      message = JSON.parse(body).error?.message ?? message;
    } catch {}
    throw new Error(`OpenAI ${res.status}: ${message}`);
  }

  async function text(model: string, req: ModelRequest, options: Record<string, unknown>): Promise<ModelResult> {
    const input = req.input as TextInput;
    // JSON mode requires the word "JSON" to appear in the input itself.
    const prompt = input.json ? `${input.prompt}\n\nReply with a single JSON object.` : input.prompt;
    const content: unknown[] = [{ type: 'input_text', text: prompt }];
    for (const img of input.images ?? []) {
      content.push({
        type: 'input_image',
        image_url: `data:${img.mime};base64,${toBase64(img.data)}`,
      });
    }
    const body: Record<string, unknown> = {
      model,
      instructions: input.system,
      input: [{ role: 'user', content }],
      store: false,
    };
    if (input.json) body.text = { format: { type: 'json_object' } };
    if (options.effort) body.reasoning = { effort: options.effort };
    // Streamed, so that a long answer keeps the connection alive instead of
    // sitting silent until some hop in between gives up on it.
    body.stream = true;
    const res = await fetch(`${base}/responses`, {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok || !res.body) await fail(res);

    let out = '';
    let usage: ModelResult['usage'];
    let failure: string | undefined;
    const handle = (data: string) => {
      if (!data || data === '[DONE]') return;
      let event: any;
      try {
        event = JSON.parse(data);
      } catch {
        return;
      }
      if (event.type === 'response.output_text.delta') out += event.delta ?? '';
      else if (event.type === 'response.completed') {
        usage = { inputTokens: event.response?.usage?.input_tokens, outputTokens: event.response?.usage?.output_tokens };
      } else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
        failure =
          event.response?.error?.message ?? event.response?.incomplete_details?.reason ?? event.message ?? 'the response did not complete';
      }
    };
    const decoder = new TextDecoder();
    let buffer = '';
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
        handle(
          block
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n'),
        );
      }
    }
    if (failure) throw new Error(`OpenAI: ${failure}`);
    if (!usage && !out) throw new Error('OpenAI: the connection closed before an answer arrived');
    return { output: out, usage };
  }

  async function transcribe(model: string, req: ModelRequest): Promise<ModelResult> {
    const input = req.input as AudioInput;
    const mime = input.mime.split(';')[0]!;
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([new Uint8Array(input.audio)], { type: mime }), `speech.${EXT[mime] ?? 'webm'}`);
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: headers(),
      body: form,
      signal: req.signal,
    });
    if (!res.ok) await fail(res);
    return { output: ((await res.json()) as any).text ?? '' };
  }

  async function speak(model: string, req: ModelRequest, options: Record<string, unknown>): Promise<ModelResult> {
    const input = req.input as SpeakInput;
    const res = await fetch(`${base}/audio/speech`, {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, voice: options.voice ?? 'alloy', input: input.text, response_format: 'mp3' }),
      signal: req.signal,
    });
    if (!res.ok) await fail(res);
    return { output: { audio: new Uint8Array(await res.arrayBuffer()), mime: 'audio/mpeg' } };
  }

  return {
    name: 'openai',
    call(model: string, role: Role, req: ModelRequest, options: Record<string, unknown> = {}) {
      if (role === 'transcribe') return transcribe(model, req);
      if (role === 'speak') return speak(model, req, options);
      return text(model, req, options);
    },
  };
}
