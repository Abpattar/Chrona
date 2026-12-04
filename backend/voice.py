"""
Chrona Voice Transcription Service
===================================
Transcribes natural spoken audio using:
1. Groq Whisper (`whisper-large-v3-turbo`) — ultra-fast free tier
2. Google Gemini Multimodal Audio fallback (`AIRouter.parse_multimodal_with_gemini`)
"""
import os
import io
from typing import Optional
from ai_router import AIRouter


def transcribe_audio_bytes(
    audio_bytes: bytes,
    filename: str = "voice.webm",
    mime_type: str = "audio/webm",
    router: Optional[AIRouter] = None,
) -> dict:
    if not audio_bytes:
        raise ValueError("Empty audio payload")

    router = router or AIRouter()
    errors = []

    # 1. Try Groq Whisper first (fastest & specialized for speech)
    groq_client = next(iter(router.groq_clients.values()), None)
    if groq_client:
        try:
            audio_file = io.BytesIO(audio_bytes)
            audio_file.name = filename or "voice.webm"
            resp = groq_client.audio.transcriptions.create(
                file=(audio_file.name, audio_bytes),
                model=os.getenv("GROQ_WHISPER_MODEL", "whisper-large-v3-turbo"),
                response_format="json",
                language="en",
            )
            text = (getattr(resp, "text", None) or (resp.get("text") if isinstance(resp, dict) else "") or "").strip()
            if text:
                return {"transcript": text, "provider": "groq-whisper"}
        except Exception as e:
            errors.append(f"Groq Whisper: {e}")

    # 2. Fallback to Gemini Multimodal Audio
    if router.gemini_key:
        try:
            prompt = (
                "Transcribe the user's spoken audio accurately into plain English text. "
                "Preserve dates, times, priorities, deadlines, and all listed tasks verbatim. "
                "Return ONLY the transcript text with no extra commentary."
            )
            text = router.parse_multimodal_with_gemini(
                file_bytes=audio_bytes,
                mime_type=mime_type or "audio/webm",
                prompt=prompt,
                json_mode=False,
            )
            if isinstance(text, str) and text.strip():
                return {"transcript": text.strip(), "provider": "gemini-audio"}
        except Exception as e:
            errors.append(f"Gemini Audio: {e}")

    raise RuntimeError(f"Voice transcription failed: {' | '.join(errors) or 'No AI provider configured'}")
