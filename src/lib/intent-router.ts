import { mentionsCrisis } from './safety';
import { lastCitations, lastLanguage, type SessionMessage } from './session';
import type { Situation } from './retrieve';

/** Fast heuristic intent detector to skip extractSituation LLM call for simple greetings and acknowledgments. */
export function detectFastIntent(message: string, previousLanguage?: string): Situation | null {
  if (mentionsCrisis(message)) return null;

  const trimmed = message.trim();
  const words = trimmed.split(/\s+/);
  if (words.length > 22) return null;
  if (looksLikeSeriousDilemma(trimmed)) return null;

  const clean = trimmed.toLowerCase().replace(/[.,!?;:।॥"']/g, '').trim();

  const COMPANION_QUERIES = [
    'how are you', 'how are you doing', 'what are you doing', 'what are you up to', 'what\'s up', 'whats up', 'wyd',
    'did you eat', 'have you eaten', 'had your dinner', 'had your lunch', 'had lunch', 'had dinner',
    'talk to me', 'talk with me', 'let\'s talk', 'lets talk', 'speak with me', 'just wanted to chat',
    'i am bored', 'im bored', 'feeling bored', 'bore adikuthu', 'bore adikkuthu',
    'kya kar rahe ho', 'khana khaya', 'kaise ho',
    'சாப்பிட்டியா', 'சாப்டியா', 'சாப்பிட்டீங்களா', 'என்ன பண்ற', 'என்ன பண்றீங்க',
    'எப்படி இருக்க', 'எப்படி இருக்கீங்க', 'சும்மா பேசலாம்', 'பேசுடா', 'பேசுங்க',
    'bore அடிக்குது', 'போர் அடிக்குது',
  ];

  if (COMPANION_QUERIES.some((q) => matchesCasualPhrase(clean, q))) {
    const isTa = /[஀-௿]/.test(trimmed) || clean.includes('adikuthu') || clean.includes('pesu');
    const isHi = /[ऀ-ॿ]/.test(trimmed) || clean.includes('kaise') || clean.includes('kya');
    const detectedLang = isTa ? 'ta' : isHi ? 'hi' : previousLanguage || 'en';
    return {
      intent: 'companion',
      replyLanguage: detectedLang,
      emotions: [],
      situation: '',
      need: '',
      themes: [],
      crisis: false,
      continuesPrevious: false,
    };
  }

  const ACKS = new Set([
    'thank you', 'thanks', 'thank you krishna', 'thanks krishna', 'dhanyawad', 'shukriya', 'nandri',
    'ok', 'okay', 'got it', 'sure', 'alright', 'i agree', 'will do', 'i will do that', 'yes', 'understood',
    'fine', 'cool',
    'okay krishna', 'ok krishna', 'thanks krishna', 'thank you krishna', 'okay கிருஷ்ணா',
    'சரி', 'சரிங்க', 'சரி கிருஷ்ணா', 'சரிங்க கிருஷ்ணா', 'ஓகே கிருஷ்ணா', 'நன்றி', 'நன்றி கிருஷ்ணா', 'ரொம்ப நன்றி',
  ]);

  if (ACKS.has(clean)) {
    const isTa = /[஀-௿]/.test(trimmed) || clean.includes('nandri') || clean.includes('sari');
    const isHi = /[ऀ-ॿ]/.test(trimmed) || clean.includes('dhanyawad') || clean.includes('shukriya');
    const detectedLang = isTa ? 'ta' : isHi ? 'hi' : previousLanguage || 'en';
    return {
      intent: 'acknowledgment',
      replyLanguage: detectedLang,
      emotions: [],
      situation: '',
      need: '',
      themes: [],
      crisis: false,
      continuesPrevious: true,
    };
  }

  const GREETINGS = new Set([
    'hi', 'hello', 'hey', 'namaste', 'namaskar', 'pranam', 'pranaam',
    'radhe radhe', 'radhey radhey', 'jai shri krishna', 'hare krishna',
    'good morning', 'good evening', 'good afternoon', 'good day',
    'vanakkam', 'namaskaram',
  ]);

  if (GREETINGS.has(clean)) {
    const isTa = /[஀-௿]/.test(trimmed) || clean.includes('vanakkam') || clean.includes('namaskaram');
    const isHi = /[ऀ-ॿ]/.test(trimmed) || clean.includes('namaste') || clean.includes('pranam');
    const detectedLang = isTa ? 'ta' : isHi ? 'hi' : previousLanguage || 'en';
    return {
      intent: 'greeting',
      replyLanguage: detectedLang,
      emotions: [],
      situation: '',
      need: '',
      themes: [],
      crisis: false,
      continuesPrevious: false,
    };
  }

  const ABOUT_ME = new Set([
    'who are you', 'what are you', 'are you real', 'how do you work', 'tell me about yourself',
  ]);

  if (ABOUT_ME.has(clean)) {
    return {
      intent: 'about_me',
      replyLanguage: previousLanguage || 'en',
      emotions: [],
      situation: '',
      need: '',
      themes: [],
      crisis: false,
      continuesPrevious: false,
    };
  }

  if (looksLikeCasualCompanion(clean, trimmed, words.length)) {
    const isTa = /[஀-௿]/.test(trimmed);
    const isHi = /[ऀ-ॿ]/.test(trimmed);
    return {
      intent: 'companion',
      replyLanguage: isTa ? 'ta' : isHi ? 'hi' : previousLanguage || 'en',
      emotions: [],
      situation: '',
      need: '',
      themes: [],
      crisis: false,
      continuesPrevious: false,
    };
  }

  return null;
}

const DILEMMA =
  /\b(what should i do|what do i do|i (lost|failed|die|died)|my (father|mother|job|manager)|suicide|kill myself|sloka|verse|gita|karma yoga|betray|died|death)\b/i;

function looksLikeSeriousDilemma(message: string): boolean {
  return DILEMMA.test(message) || /தெரியல|என்ன பண்ண|துரோகம்|இறந்து/.test(message);
}

function matchesCasualPhrase(clean: string, phrase: string): boolean {
  if (clean === phrase) return true;
  const extra = clean.length - phrase.length;
  if (extra <= 0 || extra > 22) return false;
  if (clean.startsWith(phrase)) {
    const rest = clean.slice(phrase.length).trim();
    return rest.length === 0 || /^(krishna|கிருஷ்ணா|yaar|da|di|macha)$/i.test(rest);
  }
  if (clean.endsWith(phrase)) {
    const prefix = clean.slice(0, clean.length - phrase.length).trim();
    return /^(hey|hi|hello|krishna|hey krishna|hi krishna|கிருஷ்ணா)$/i.test(prefix);
  }
  return false;
}

function looksLikeCasualCompanion(clean: string, original: string, wordCount: number): boolean {
  if (wordCount > 18) return false;
  if (/\b(should i|tell me what to do|bhagavad|sloka|verse)\b/i.test(clean)) return false;
  if (/feel.{0,16}(bad|sad|low|alone|bored|heavy|down)/i.test(clean)) return true;
  if (/talk to me|just wanted to chat|make me laugh|tell me a story|bore /.test(clean)) return true;
  if (/கவலை|bore|சாப்பிட்ட|எப்படி இருக்|கதை சொல்ல|தனியா/.test(original)) return true;
  return false;
}

const FOLLOW_UP_PATTERNS = [
  /^explain (that|this|it)\b/i,
  /^what does (that|this|it) mean/i,
  /^can you explain\b/i,
  /^tell me (more|in|again)\b/i,
  /^say (that|it) (in|again)\b/i,
  /\b(in tamil|in hindi|in english|tamil la|hindi mein)\b/i,
  /^give (me )?(an )?example\b/i,
  /^what did you mean\b/i,
  /^clarify\b/i,
  /^(அது|இது) என்ன (அர்த்தம்|மீனிங்)/,
  /^மறுபடியும் சொல்ல/i,
  /^वह क्या मतलब/i,
];

const LANGUAGE_REQUEST =
  /\b(speak|reply|tell me|explain).*\b(in tamil|in hindi|in english|tamil|hindi)\b/i;

function detectLanguageRequestFast(message: string, previousLanguage?: string): Situation | null {
  const trimmed = message.trim();
  if (trimmed.split(/\s+/).length > 14) return null;
  if (!LANGUAGE_REQUEST.test(trimmed)) return null;
  const isTa = /tamil|தமிழ்/i.test(trimmed);
  const isHi = /hindi|हिंदी/i.test(trimmed);
  const replyLanguage = isTa ? 'ta' : isHi ? 'hi' : previousLanguage || 'en';
  return {
    intent: 'language_request',
    replyLanguage,
    emotions: [],
    situation: '',
    need: '',
    themes: [],
    crisis: false,
    continuesPrevious: true,
  };
}

function detectFollowUpFast(message: string, history: SessionMessage[], previousLanguage?: string): Situation | null {
  if (lastCitations(history).length === 0) return null;
  const trimmed = message.trim();
  const words = trimmed.split(/\s+/);
  if (words.length > 14) return null;
  const matches = FOLLOW_UP_PATTERNS.some((p) => p.test(trimmed));
  if (!matches) return null;
  return {
    intent: 'follow_up',
    replyLanguage: previousLanguage || 'en',
    emotions: [],
    situation: '',
    need: '',
    themes: [],
    crisis: false,
    continuesPrevious: true,
  };
}

/** Conservative routing: fast paths first, then LLM classification. */
export function routeIntent(
  message: string,
  history: SessionMessage[],
  previousLanguage?: string,
): { situation: Situation | null; route: string } {
  if (mentionsCrisis(message)) return { situation: null, route: 'crisis_llm' };

  const fast = detectFastIntent(message, previousLanguage);
  if (fast) return { situation: fast, route: `fast_${fast.intent}` };

  const follow = detectFollowUpFast(message, history, previousLanguage ?? lastLanguage(history));
  if (follow) return { situation: follow, route: 'fast_follow_up' };

  const lang = detectLanguageRequestFast(message, previousLanguage ?? lastLanguage(history));
  if (lang) return { situation: lang, route: 'fast_language_request' };

  return { situation: null, route: 'llm_situation' };
}