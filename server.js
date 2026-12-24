const express = require('express');
const path = require('path');

const { buildExercisePrompt } = require('./lib/exercise-prompt');
const { validateBatch } = require('./lib/exercise-validation');
const { resolveTopic } = require('./lib/grammar-rules');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const AITUNNEL_MODELS = (process.env.AI_MODELS || process.env.AITUNNEL_MODELS || process.env.AI_MODEL ||
  process.env.AITUNNEL_MODEL || 'gpt-6-luna')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

// Сколько ждать модель. Без таймаута зависший запрос держал соединение бесконечно.
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 90_000);

// Глубина рассуждения для gpt-5/gpt-6 (reasoning_effort); 'off' — не передавать. Без неё модель
// рассуждает до предела токенов: отвечает дольше таймаута, а вызов оплачивается целиком.
const AI_REASONING_EFFORT = (() => {
  const value = String(process.env.AI_REASONING_EFFORT ?? 'low').trim().toLowerCase();
  return value && value !== 'off' ? value : null;
})();

// Предохранитель: после AI_MAX_FAILURES платных неудач подряд (таймаут, пустой или нечитаемый
// ответ) сервер перестаёт обращаться к модели на AI_PAUSE_MS, каждая следующая пауза вдвое дольше
// (до 6 ч). Игра в это время берёт встроенные вопросы, а запросы клиента ничего не стоят.
// Раньше клиент просил новую партию на каждом вопросе, и каждый неудачный вызов оплачивался.
const AI_MAX_FAILURES = Math.max(1, Number(process.env.AI_MAX_FAILURES || 3));
const AI_PAUSE_MS = Math.max(0, Number(process.env.AI_PAUSE_MS || 10 * 60_000));
const aiGuard = { failures: 0, pauses: 0, pausedUntil: 0 };

function notePaidFailure(reason) {
  aiGuard.failures += 1;
  if (aiGuard.failures < AI_MAX_FAILURES) return;
  aiGuard.failures = 0;
  aiGuard.pauses += 1;
  const pauseMs = Math.min(AI_PAUSE_MS * 2 ** (aiGuard.pauses - 1), 6 * 60 * 60_000);
  aiGuard.pausedUntil = Date.now() + pauseMs;
  console.warn(`[ai] ${AI_MAX_FAILURES} paid failures in a row (last: ${reason}) — AI paused for ${Math.round(pauseMs / 60_000)} min`);
}

function notePaidSuccess() {
  aiGuard.failures = 0;
  aiGuard.pauses = 0;
}

function aiKey() {
  return process.env.AITUNNEL_API_KEY || '';
}

function aiBaseUrl() {
  return (process.env.AI_BASE_URL || 'https://api.aitunnel.ru/v1').replace(/\/$/, '');
}

// Запрос к модели. Следующая модель из списка пробуется, только если эта отказала сразу
// (HTTP-ошибка: модели нет, сервис недоступен) — такой отказ не тарифицируется. Если модель
// приняла запрос, AI Tunnel берёт деньги за всё, что она сгенерировала, даже когда мы не дождались
// ответа. Поэтому на таймауте, обрыве и пустом ответе перебор останавливается: следующая модель
// стоила бы ещё столько же (раньше за один запрос уходило до пяти платных вызовов подряд).
async function requestAiText(prompt, maxTokens, systemPrompt = '') {
  const key = aiKey();
  if (!key) {
    const error = new Error('AITUNNEL_API_KEY is not configured');
    error.statusCode = 503;
    throw error;
  }

  const fail = (statusCode, message) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
  };

  const pausedFor = aiGuard.pausedUntil - Date.now();
  if (pausedFor > 0) {
    throw fail(503, `AI paused after repeated failures, retry in ${Math.ceil(pausedFor / 60_000)} min`);
  }

  const errors = [];
  for (const model of AITUNNEL_MODELS) {
    // Рассуждающие модели не принимают max_tokens и просят max_completion_tokens; старые (gpt-4o)
    // не знают reasoning_effort. На такой отказ (400, бесплатный) та же модель повторяется.
    let tokenField = 'max_tokens';
    let effort = AI_REASONING_EFFORT;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
      let response;
      let bodyText;
      try {
        response = await fetch(`${aiBaseUrl()}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            [tokenField]: maxTokens,
            ...(effort ? { reasoning_effort: effort } : {}),
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: prompt },
            ],
          }),
          signal: controller.signal,
        });
        bodyText = await response.text();
      } catch (error) {
        const reason = error?.name === 'AbortError'
          ? `no answer within ${Math.round(AI_TIMEOUT_MS / 1000)} s`
          : error?.message || String(error);
        console.warn(`[ai] ${model}: ${reason} — stop, the call is already billed`);
        notePaidFailure(`${model}: ${reason}`);
        throw fail(504, `AI generation stopped at ${model}: ${reason}`);
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        if (response.status === 400 && tokenField === 'max_tokens' && /max_completion_tokens/.test(bodyText)) {
          tokenField = 'max_completion_tokens';
          continue;
        }
        if (response.status === 400 && effort && /reasoning/i.test(bodyText)) {
          effort = null;
          continue;
        }
        errors.push(`${model}: HTTP ${response.status} ${bodyText.slice(0, 220)}`);
        break;
      }

      let data;
      try {
        data = JSON.parse(bodyText);
      } catch (_) {
        notePaidFailure(`${model}: answer is not JSON`);
        throw fail(502, `AI generation stopped at ${model}: answer is not JSON`);
      }
      const choice = data.choices?.[0];
      const content = choice?.message?.content;
      if (content && content.trim()) return content.trim();
      notePaidFailure(`${model}: empty response`);
      throw fail(502, `AI generation stopped at ${model}: empty response (finish_reason: ${choice?.finish_reason || '?'})`);
    }
  }

  throw fail(502, `AI generation failed, every model refused: ${errors.join(' | ')}`);
}

function answerSnippet(text, max = 1200) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Модель отвечает массивом, объектом { questions: [...] }, в ```-ограде или с текстом вокруг.
// Не JSON — пустой список: негодный, но оплаченный ответ учитывает маршрут.
function parseModelQuestions(text) {
  const raw = String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const candidates = [raw];
  const array = raw.match(/\[[\s\S]*\]/);
  if (array) candidates.push(array[0]);
  const object = raw.match(/\{[\s\S]*\}/);
  if (object) candidates.push(object[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.questions)) return parsed.questions;
    } catch {
      // следующий кандидат
    }
  }
  return [];
}

// Überzählige Aufgaben eines Durchgangs für den nächsten Abruf.
const questionPool = {};

/** Das JSON-Array aus der Modellantwort schneiden und parsen. */
function parseQuestionArray(text) {
  return parseModelQuestions(text);
}

app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/generate-questions', async (req, res) => {
  const { level, lexicalTopic, grammarTopic, isWortstellung, count, exclude } = req.body || {};

  if (!level || !grammarTopic) {
    return res.status(400).json({ error: 'level and grammarTopic are required' });
  }

  if (!aiKey()) {
    return res.status(503).json({ error: 'AITUNNEL_API_KEY is not configured' });
  }

  const questionsCount = Math.max(1, Math.min(20, Number(count) || 10));
  const cacheKey = `${level}:${grammarTopic}:${lexicalTopic || ''}:${isWortstellung ? 'w' : 'g'}`;

  if (questionPool[cacheKey] && questionPool[cacheKey].length >= questionsCount) {
    return res.json({ questions: questionPool[cacheKey].splice(0, questionsCount) });
  }

  // Etwas mehr anfordern, als gebraucht wird: Die Substanz- und Dublettenprüfung
  // sortiert regelmäßig einzelne Aufgaben aus.
  const requestCount = Math.min(20, questionsCount + 4);

  const prompt = buildExercisePrompt({
    level,
    lexicalTopic,
    grammarTopic,
    isWortstellung: Boolean(isWortstellung),
    count: requestCount,
    exclude: Array.isArray(exclude) ? exclude : [],
    output: 'json',
  });

  let text;
  try {
    text = await requestAiText(prompt, 8192);
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.message || 'AI request failed' });
  }

  let parsed;
  try {
    parsed = parseQuestionArray(text);
  } catch (err) {
    console.error('JSON parse error:', err.message, 'Raw text:', answerSnippet(text, 600));
    notePaidFailure('parse error');
    return res.status(502).json({ error: 'Failed to parse LLM response', detail: answerSnippet(text) });
  }

  const { questions, rejected, formatCounts } = validateBatch(parsed, {
    grammarTopic,
    isWortstellung: Boolean(isWortstellung),
    count: questionsCount,
    exclude: Array.isArray(exclude) ? exclude : [],
  });

  // Die Ablehnungsgründe zeigen, woran das Modell gerade scheitert — ohne sie
  // sieht man nur, dass zu wenige Aufgaben ankommen.
  if (rejected.length) {
    console.warn(
      `[${resolveTopic(grammarTopic) || grammarTopic} ${level}] ${questions.length}/${parsed.length} Aufgaben übernommen;` +
      ` aussortiert: ${rejected.join('; ')}`
    );
  }
  if (questions.length) {
    console.log(`[${resolveTopic(grammarTopic) || grammarTopic} ${level}] Formate:`, formatCounts);
  }

  if (!questions.length) {
    console.warn(`[ai] no usable questions: ${answerSnippet(text, 600)}`);
    notePaidFailure('no usable questions');
    return res.status(502).json({
      error: 'No valid questions in LLM response',
      detail: rejected.slice(0, 5).join('; ') || answerSnippet(text),
    });
  }
  notePaidSuccess();

  if (questions.length > questionsCount) {
    if (!questionPool[cacheKey]) questionPool[cacheKey] = [];
    questionPool[cacheKey].push(...questions.slice(questionsCount));
  }

  res.json({ questions: questions.slice(0, questionsCount) });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Drucker game running on port ${PORT}`);
});
