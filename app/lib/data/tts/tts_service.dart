import 'dart:typed_data';

/// Thrown for any TTS failure — empty text, missing server configuration,
/// provider errors, rate limits, or network failures. [message] is safe to
/// show to the user or log; it never contains the ElevenLabs API key.
class TtsException implements Exception {
  final String message;

  /// True for a failure that is plausibly momentary (network drop, provider
  /// 502/503), where one more attempt is worth making. False for timeouts and
  /// rate limits (retrying only makes them worse), configuration errors and
  /// bad requests (retrying cannot help).
  final bool retryable;

  const TtsException(this.message, {this.retryable = false});

  @override
  String toString() => 'TtsException: $message';
}

/// Converts text to spoken audio via the `tts-speak` Supabase Edge Function.
/// The ElevenLabs API key never reaches the client — only the server-side
/// function holds it.
abstract class TtsService {
  /// Synthesizes [text] and returns the raw audio bytes (MP3).
  ///
  /// Throws [TtsException] for empty text, missing server configuration,
  /// provider errors (including rate limiting), or network failures.
  Future<Uint8List> textToSpeech(String text);
}
