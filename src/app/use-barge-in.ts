'use client';

/**
 * Barge-in detection now runs on the shared session microphone in `useVoiceCapture`.
 * This module keeps the preference key so existing saved settings still apply.
 */
export const BARGE_IN_PREF_KEY = 'gita.barge_in';
