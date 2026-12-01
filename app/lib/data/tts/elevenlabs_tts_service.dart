import 'dart:async';
import 'dart:typed_data';

import 'tts_service.dart';
import 'tts_transport.dart';

/// Calls the `tts-speak` Supabase Edge Function, which holds the ElevenLabs
/// API key server-side and does the actual synthesis call. The client never
/// talks to ElevenLabs directly and doesn't need to know which voice is
/// configured — that's the `ELEVENLABS_VOICE_ID` secret on the server, and
/// the server never accepts a client-supplied override.
class ElevenLabsTtsService implements TtsService {
  /// Backstop for one chunk of speech. The transport and the function each
  /// have their own, shorter deadlines (9s to ElevenLabs, 12s in the app), so
  /// this only fires if a transport hangs without honouring its own.
  static const Duration defaultRequestTimeout = Duration(seconds: 14);

  final TtsTransport _transport;
  final Duration requestTimeout;

  ElevenLabsTtsService(this._transport, {this.requestTimeout = defaultRequestTimeout});

  @override
  Future<Uint8List> textToSpeech(String text) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty) {
      throw const TtsException('There is no text to speak.');
    }

    final TtsTransportResult result;
    try {
      result = await _transport.invoke(trimmed).timeout(requestTimeout);
    } on TimeoutException {
      throw const TtsException(_timeoutMessage);
    }

    if (result.status == 200 && result.data is Uint8List) {
      final bytes = result.data as Uint8List;
      if (bytes.isEmpty) {
        throw const TtsException('The speech service returned no audio.');
      }
      return bytes;
    }

    throw TtsException(_messageFor(result), retryable: _isTransient(result.status));
  }

  /// Only failures that are plausibly momentary: no connection at all (0), or
  /// the provider briefly unavailable (502/503). Not timeouts (408/504) or
  /// rate limits (429) — a retry would only add to the wait or the pressure.
  static bool _isTransient(int status) => status == 0 || status == 502 || status == 503;

  static const String _timeoutMessage = 'The speech service took too long to respond.';

  String _messageFor(TtsTransportResult result) {
    final data = result.data;
    if (result.status == 408 || result.status == 504) return _timeoutMessage;
    if (data is Map && data['error'] is String) {
      return data['error'] as String;
    }
    if (result.status == 0) {
      return 'Could not reach the speech service. Check your connection.';
    }
    if (result.status == 429) {
      return 'The speech service is rate limited right now. Try again shortly.';
    }
    return 'The speech service failed (status ${result.status}).';
  }
}
