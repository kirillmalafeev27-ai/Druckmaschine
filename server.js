const express = require('express');
const path = require('path');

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

const questionPool = {};

const TOPIC_RULES = {
  'Infinitiv mit zu': `Verwende NUR Verben, die "zu + Infinitiv" verlangen: versuchen, beginnen, anfangen, aufhören, vorhaben, hoffen, vergessen, planen, sich freuen, Lust haben, Es ist wichtig/möglich/schwer... NIEMALS Modalverben (können, müssen, sollen, wollen, dürfen, mögen) — diese stehen mit Infinitiv OHNE "zu"! Richtig: "Er versucht, den Bahnhof zu finden." | Falsch: "Er kann den Bahnhof zu finden."`,

  'Modalverben': `Modalverben: können, müssen, sollen, wollen, dürfen, mögen/möchten. Modalverb auf Position 2, Infinitiv am Satzende OHNE "zu"! Richtig: "Er kann den Bahnhof finden." | Falsch: "Er kann den Bahnhof zu finden."`,

  'Perfekt': `sein + Partizip II bei: Bewegungsverben (gehen→ist gegangen, fahren→ist gefahren, kommen→ist gekommen, fliegen→ist geflogen, laufen→ist gelaufen), Zustandsänderung (einschlafen→ist eingeschlafen, aufwachen, sterben, werden, bleiben). haben + Partizip II bei ALLEN anderen Verben (machen→hat gemacht, essen→hat gegessen, lesen→hat gelesen). Partizip II: ge-...-t (regelmäßig: gemacht, gekauft), ge-...-en (unregelmäßig: gegangen, geschrieben). Verben auf -ieren: KEIN ge- (studiert, telefoniert). Trennbare: ge- zwischen Präfix und Stamm (ein·ge·kauft, auf·ge·standen). Untrennbare (be-, er-, ver-, ent-, zer-, emp-, miss-): KEIN ge- (besucht, verstanden, erzählt).`,

  'Präteritum': `Regelmäßig: Stamm + -te/-test/-te/-ten/-tet/-ten (machte, sagtest). Unregelmäßig: Stammvokalwechsel OHNE -te (gehen→ging, sehen→sah, nehmen→nahm, schreiben→schrieb, lesen→las, sprechen→sprach). Mischverben: Vokalwechsel + -te (bringen→brachte, denken→dachte, kennen→kannte, wissen→wusste).`,

  'Dativ': `Dativpräpositionen: mit, nach, bei, seit, von, zu, aus, gegenüber, ab. Dativverben: helfen, danken, gehören, gefallen, schmecken, passen, gratulieren, antworten, folgen. Formen: dem (m/n), der (f), den + -n (Pl). ein→einem (m/n), eine→einer (f).`,

  'Akkusativ': `Akkusativpräpositionen: durch, für, gegen, ohne, um. Formen: den (m), die (f), das (n), die (Pl). ein→einen (m), eine (f), ein (n). Transitive Verben: sehen, kaufen, essen, trinken, lesen, schreiben, brauchen, haben, finden.`,

  'Genitiv': `Genitivpräpositionen: wegen, trotz, während, innerhalb, außerhalb, statt/anstatt. Maskulin/Neutrum: des/eines + Nomen mit -(e)s (des Mannes, eines Kindes). Feminin: der/einer + Nomen OHNE Endung (der Frau, einer Studentin). Plural: der + Nomen OHNE Endung (der Kinder).`,

  'Adjektivdeklination': `Nach bestimmtem Artikel (der/die/das): -e (Nom. Sg. alle Genera), -en (alle anderen Fälle). Nach unbestimmtem Artikel (ein/kein/mein): -er (Nom.m), -es (Nom./Akk.n), -e (Nom./Akk.f), -en (alle anderen). Ohne Artikel: starke Endungen — Signalendungen des bestimmten Artikels: -er (m.Nom), -e (f.Nom/Akk), -es (n.Nom/Akk), -en (Dat/Gen), -em (m/n.Dat). Richtig: "ein alter Mann" (m.Nom), "mit dem alten Mann" (m.Dat) | Falsch: "ein alten Mann", "mit dem alter Mann"`,

  'Wechselpräpositionen': `an, auf, hinter, in, neben, über, unter, vor, zwischen. Wohin? (Bewegung/Richtung) → Akkusativ: "Ich stelle das Buch auf den Tisch." (stellen, legen, setzen, hängen) Wo? (Position/Ort) → Dativ: "Das Buch steht auf dem Tisch." (stehen, liegen, sitzen, hängen)`,

  'Negation': `"nicht" verneint: Verben, Adjektive, Adverbien, Präpositionalphrasen. Position: vor dem verneinten Element. "kein/keine/keinen/keinem/keiner" ersetzt unbestimmten Artikel oder Nullartikel + Nomen. Richtig: "Ich habe kein Auto." | Falsch: "Ich habe nicht Auto." Richtig: "Ich komme nicht aus Berlin." | Falsch: "Ich komme kein aus Berlin."`,

  'Wortstellung im Hauptsatz': `Finites Verb IMMER auf Position 2! Inversion bei Adverb/Objekt auf Pos.1: Verb Pos.2, Subjekt Pos.3. Richtig: "Gestern ging ich ins Kino." | Falsch: "Gestern ich ging ins Kino."`,

  'Wortstellung im Nebensatz': `Nach Konjunktion (weil, dass, wenn, ob, als, nachdem, obwohl): finites Verb am SATZENDE. Richtig: "Ich weiß, dass er morgen kommt." | Falsch: "Ich weiß, dass er kommt morgen." Perfekt im Nebensatz: "..., weil er nach Hause gegangen ist." (Hilfsverb am Ende!)`,

  'dass-Sätze': `"dass" + Nebensatzwortstellung (Verb am Ende). Richtig: "Ich glaube, dass er recht hat." | Falsch: "Ich glaube, dass er hat recht."`,

  'weil-Sätze': `"weil" + Nebensatzwortstellung (Verb am Ende). Richtig: "Ich bleibe zu Hause, weil ich krank bin." | Falsch: "Ich bleibe zu Hause, weil ich bin krank."`,

  'wenn-Sätze': `"wenn" + Verb am Ende. Hauptsatz nach wenn-Satz: Verb auf Position 1. Richtig: "Wenn es regnet, bleibe ich zu Hause." | Falsch: "Wenn es regnet, ich bleibe zu Hause."`,

  'Relativsätze': `Relativpronomen: Genus/Numerus vom BEZUGSWORT, aber Kasus von der FUNKTION im Nebensatz! Bestimme den Kasus: Was ist die Rolle des Relativpronomens im Nebensatz? Subjekt→Nom, direktes Objekt→Akk, indirektes Objekt→Dat. Nom: der/die/das/die. Akk: den/die/das/die. Dat: dem/der/dem/denen. Gen: dessen/deren. Richtig: "Der Turm, den man sehen kann" (Akk! weil: man sieht DEN Turm). Falsch: "Der Turm, dem man sehen kann." Richtig: "Der Mann, dem ich helfe" (Dat! weil: ich helfe DEM Mann). Verb am Ende des Relativsatzes!`,

  'Konjunktiv II': `Irreale Wünsche, höfliche Bitten, Ratschläge. würde + Infinitiv (Standard). Eigene Formen: wäre, hätte, könnte, müsste, sollte, dürfte, wüsste, käme, ginge, bräuchte. Richtig: "Wenn ich reich wäre, würde ich reisen." | Falsch: "Wenn ich reich würde sein..."`,

  'Passiv': `Vorgangspassiv: werden + Partizip II. "Das Buch wird gelesen." Zustandspassiv: sein + Partizip II. "Das Fenster ist geöffnet." Agens: von + Dativ. Präteritum: wurde + P.II. Perfekt: ist + P.II + worden.`,

  'Präsens': `Konjugation: -e, -st, -t, -en, -t, -en. Stammvokalwechsel (2./3. Sg.): e→i (sprechen→spricht, helfen→hilft), e→ie (lesen→liest, sehen→sieht), a→ä (fahren→fährt, schlafen→schläft). Verben auf -ten/-den: Bindevokal -e- (du arbeitest, er arbeitet).`,

  'Futur I': `werden + Infinitiv. werden: werde, wirst, wird, werden, werdet, werden. Richtig: "Ich werde morgen kommen." | Falsch: "Ich werde morgen zu kommen."`,

  'Imperativ': `du: Stamm (+e optional): "Komm!", "Mach!". e→i/ie bleibt: "Sprich!", "Lies!", "Nimm!" (KEIN -st, KEIN Pronomen). a→ä fällt weg: "Fahr!" (nicht "Fähr!"). ihr: wie Präsens ohne "ihr": "Kommt!", "Lest!". Sie: Infinitiv + Sie: "Kommen Sie!", "Lesen Sie!"`,

  'Artikel': `Bestimmt: der (m), die (f), das (n), die (Pl). Unbestimmt: ein (m/n), eine (f). Genus-Regeln: -ung/-heit/-keit/-schaft/-tion/-tät → die. -chen/-lein → das. -er/-ling → oft der.`,

  'Nominativ': `Subjekt im Nominativ. Prädikativ nach sein/werden/bleiben ebenfalls Nominativ. Richtig: "Der Mann ist ein guter Lehrer." | Falsch: "Der Mann ist einen guten Lehrer."`,
};

function isValidQuestion(q) {
  return (
    q &&
    typeof q.text === 'string' &&
    typeof q.display === 'string' &&
    Array.isArray(q.options) &&
    q.options.length === 4 &&
    typeof q.correct === 'number' &&
    q.correct >= 0 &&
    q.correct <= 3
  );
}

app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

const DIFFICULTY_RULES = {
  1: 'Schwierigkeit 1 (leicht): kurze, klare Sätze. Die falschen Optionen enthalten EINEN deutlichen, gut erkennbaren Fehler.',
  2: 'Schwierigkeit 2 (mittel): normale Sätze. Die falschen Optionen sind plausibel, aber bei Aufmerksamkeit erkennbar.',
  3: 'Schwierigkeit 3 (schwer): längere Sätze mit Nebeninformationen. Die falschen Optionen sind subtil und verlangen genaues Nachdenken.',
  4: 'Schwierigkeit 4 (sehr schwer): anspruchsvolle, längere Sätze. Die falschen Optionen sind sehr trickreich (typische Fehlerquellen, fast richtig) — nur wer die Regel wirklich beherrscht, findet die richtige Antwort.'
};

app.post('/api/generate-questions', async (req, res) => {
  const { level, lexicalTopic, grammarTopic, isWortstellung, difficulty, count, exclude } = req.body;

  if (!level || !grammarTopic) {
    return res.status(400).json({ error: 'level and grammarTopic are required' });
  }

  if (!process.env.AITUNNEL_API_KEY) {
    return res.status(503).json({ error: 'AITUNNEL_API_KEY is not configured' });
  }

  const difficultyTier = Math.min(4, Math.max(1, Number(difficulty) || 1));
  const difficultyRule = DIFFICULTY_RULES[difficultyTier];
  const questionsCount = count || 30;
  const cacheKey = `${level}:${grammarTopic}:${lexicalTopic || ''}:${isWortstellung ? 'w' : 'g'}:d${difficultyTier}`;

  if (questionPool[cacheKey] && questionPool[cacheKey].length >= questionsCount) {
    const cached = questionPool[cacheKey].splice(0, questionsCount);
    res.json({ questions: cached });
    return;
  }

  let excludeNote = '';
  if (exclude && exclude.length > 0) {
    const short = exclude.slice(-10).map(t => `"${t}"`).join(', ');
    excludeNote = `\nVerwende diese Sätze NICHT: ${short}`;
  }

  const topicRule = TOPIC_RULES[grammarTopic] || '';

  let taskDescription;
  if (isWortstellung) {
    taskDescription = `Erstelle ${questionsCount} Wortstellungsübungen für Deutsch (Niveau ${level}).
Grammatikthema: ${grammarTopic}.
${lexicalTopic ? `Lexikalisches Thema: ${lexicalTopic}. Alle Sätze müssen Wörter aus diesem Thema verwenden.` : ''}

Format:
- "display": Wörter/Phrasen durch " / " getrennt in ZUFÄLLIGER Reihenfolge (NICHT in der korrekten Reihenfolge!)
- "options": 4 vollständige deutsche Sätze — NUR EINER ist grammatisch korrekt
- "correct": Index der korrekten Option (0–3), GLEICHMÄSSIG verteilt
- "text": Kurze Anweisung auf Russisch (z.B. "Расставь слова в правильном порядке:")

Regeln für Wortstellungsübungen:
- Die Wörter in "display" MÜSSEN durcheinander sein — NICHT in der korrekten Reihenfolge!
- NUR EIN Satz darf korrekt sein. Inversionen (z.B. "Morgen gehe ich" statt "Ich gehe morgen") sind AUCH korrekt — biete sie NICHT als falsche Option an!
- Falsche Optionen: klare Wortstellungsfehler (Verb nicht auf Position 2 im Hauptsatz, Verb nicht am Ende im Nebensatz usw.)
- Jeder Satz ANDERS (verschiedene Subjekte, Verben, Situationen)`;
  } else {
    taskDescription = `Erstelle ${questionsCount} Grammatikübungen (Lückenübungen) für Deutsch (Niveau ${level}).
Grammatikthema: ${grammarTopic}.
${lexicalTopic ? `Lexikalisches Thema: ${lexicalTopic}. Alle Sätze müssen Wörter aus diesem Thema verwenden.` : ''}

Format:
- "display": Deutscher Satz mit Lücke ___ an der relevanten Stelle
- "options": 4 Optionen auf Deutsch — NUR EINE ist grammatisch korrekt
- "correct": Index der korrekten Option (0–3), GLEICHMÄSSIG verteilt
- "text": Kurze Anweisung auf Russisch (z.B. "Выбери правильный вариант:")

Regeln für Lückenübungen:
- Falsche Optionen: EINE klare Fehlerart (falscher Kasus, falscher Artikel, falsche Endung, falsche Konjugation)
- Keine absurden oder offensichtlich falschen Optionen — sie müssen plausibel aussehen
- Jeder Satz ANDERS (verschiedene Subjekte, Verben, Situationen)`;
  }

  const prompt = `Du bist ein erfahrener DaF-Lehrer (Deutsch als Fremdsprache) und Lehrbuchautor. Du erstellst Übungen auf dem Qualitätsniveau von Schritte International, Menschen und Aspekte.

${topicRule ? `GRAMMATIKREGELN für "${grammarTopic}" — halte dich STRIKT daran:\n${topicRule}\n` : ''}
${taskDescription}

GER-Niveau: ${level}. Halte dich STRIKT an dieses Niveau! Verwende KEINE Grammatik und KEINEN Wortschatz über ${level}.
${difficultyRule}
${excludeNote}

KRITISCHE REGELN (Verstoß = Ausschuss):
1. Die korrekte Antwort MUSS grammatisch EINWANDFREI sein. Prüfe vor der Ausgabe jeden Satz: Subjekt, Prädikat, Kasus, Genus, Numerus, Wortstellung.
2. Jeder Satz MUSS VOLLSTÄNDIG und SINNVOLL abgeschlossen sein. Kein Satz darf abgeschnitten werden! Wenn ein grammatisch korrekter Satz lang sein muss — schreibe ihn lang. Die Länge ist NICHT begrenzt.
3. Falsche Optionen müssen EINEN KLAREN Fehler enthalten (falscher Kasus, Artikel, Endung, Wortstellung). Keine absurden Optionen.
4. GENAU EINE korrekte Antwort. Wenn zwei Optionen grammatisch korrekt sind — ist die Übung Ausschuss.
5. "correct" — Index der korrekten Antwort (0–3). GLEICHMÄSSIG über die Positionen verteilen.
6. Alle ${questionsCount} Sätze EINZIGARTIG: verschiedene Subjekte, Verben, Situationen. Keine Eintönigkeit.
7. Verwende lebendige, natürliche Sätze wie in den Lehrbüchern Schritte, Menschen, Aspekte.

QUALITÄTSKONTROLLE — prüfe JEDE Übung BEVOR du sie ausgibst:
1. Setze die korrekte Option in den Satz ein → ist er grammatisch PERFEKT? Kasus, Genus, Numerus, Konjugation, Wortstellung — alles korrekt?
2. Setze JEDE falsche Option ein → enthält der Satz einen KLAREN grammatischen Fehler?
3. Gibt es GENAU EINE korrekte Antwort? Wenn zwei Optionen korrekt sein könnten → Übung neu formulieren!
4. Passt die Übung zum Thema "${grammarTopic}" und zum Niveau ${level}?
5. Sind die Sätze natürlich und vollständig?

Antworte NUR mit einem validen JSON-Array, KEIN Markdown, KEINE Erklärungen:
[{"text":"Anweisung auf Russisch","display":"Deutscher Text","options":["A","B","C","D"],"correct":0}]`;

  let text;
  try {
    text = await requestAiText(prompt, 8192);
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: 'Failed to generate questions', detail: error.message });
  }

  try {
    const valid = parseModelQuestions(text).filter(isValidQuestion);
    if (!valid.length) {
      console.error('No valid questions parsed. Raw text:', answerSnippet(text, 600));
      notePaidFailure('unreadable answer');
      return res.status(502).json({ error: 'No valid questions in LLM response', detail: answerSnippet(text) });
    }
    notePaidSuccess();

    if (valid.length > questionsCount) {
      if (!questionPool[cacheKey]) questionPool[cacheKey] = [];
      questionPool[cacheKey].push(...valid.slice(questionsCount));
    }

    res.json({ questions: valid.slice(0, questionsCount) });
  } catch (err) {
    console.error('Question handling error:', err.message);
    res.status(500).json({ error: 'Failed to generate questions', detail: err.message });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Drucker game running on port ${PORT}`);
});
