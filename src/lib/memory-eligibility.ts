import type { ChatResult } from './pipeline';
import type { Intent } from './retrieve';

const PERSONAL_PATTERN =
  /job|work|career|family|mother|father|parent|marry|marriage|anxious|depress|grief|loss|commit|remember|goal|exam|semester|business|wife|husband|child|friend|betray|lonely|afraid|fear|duty|karma|பரீட்சை|செமஸ்டர்|தேர்வு|கஷ்ட|பயம்|படிக்க/i;

const REMEMBER_EXPLICIT = /\b(remember|don't forget|do not forget|keep in mind|note that)\b/i;

/** Heuristic-only gate — no extra LLM call. */
export function shouldExtractMemories(
  message: string,
  intent: Intent,
  status: ChatResult['status'],
): boolean {
  if (status === 'unavailable') return false;
  const text = message.trim();
  if (text.length < 18) return false;

  if (REMEMBER_EXPLICIT.test(text)) return true;

  switch (intent) {
    case 'greeting':
    case 'acknowledgment':
    case 'about_me':
    case 'off_topic':
    case 'harmful':
    case 'unclear':
    case 'language_request':
      return false;
    case 'follow_up':
      return false;
    case 'companion':
      return text.length >= 40 && PERSONAL_PATTERN.test(text);
    case 'problem':
      return PERSONAL_PATTERN.test(text) || text.length >= 45;
    default:
      return text.length >= 50 && PERSONAL_PATTERN.test(text);
  }
}