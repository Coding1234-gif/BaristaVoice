import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../agent/llm_order_agent_service.dart' show newRequestId;

/// Raw result of calling the `tts-speak` edge function, before
/// [ElevenLabsTtsService] (see `elevenlabs_tts_service.dart`) turns it into
/// bytes or a `TtsException`. Kept as its own seam so the service can be
/// unit tested with a hand-rolled fake instead of a real [SupabaseClient].
class TtsTransportResult {
  final int status;
  final Object? data;

  const TtsTransportResult({required this.status, required this.data});
}

abstract class TtsTransport {
  Future<TtsTransportResult> invoke(String text);
}

/// Calls the `tts-speak` edge function the same way [LlmOrderAgentService]
/// calls `order-agent` — through the Supabase client, which attaches the
/// project's auth headers. The function responds with
/// `application/octet-stream` on success, which the Supabase functions
/// client hands back as raw bytes (`Uint8List`) rather than decoding it.
///
/// No voice id is ever sent — the café's voice is a server-side secret
/// (`ELEVENLABS_VOICE_ID`), not something a client call can override.
class SupabaseTtsTransport implements TtsTransport {
  final Future<FunctionResponse> Function(
    String text,
    Future<void> abortSignal, {
    Map<String, String> headers,
  }) _invoke;

  /// Above the function's own 9s wait for ElevenLabs, so its structured 504
  /// normally arrives first; this aborts the HTTP request if even that doesn't.
  final Duration requestTimeout;

  SupabaseTtsTransport(SupabaseClient client, {this.requestTimeout = const Duration(seconds: 12)})
      : _invoke = ((text, abortSignal, {headers = const {}}) => client.functions
            .invoke('tts-speak', body: {'text': text}, abortSignal: abortSignal, headers: headers));

  /// For tests: swaps the Supabase call for a fake.
  SupabaseTtsTransport.withInvoker(this._invoke, {this.requestTimeout = const Duration(seconds: 12)});

  @override
  Future<TtsTransportResult> invoke(String text) async {
    final abort = Completer<void>();
    // Same idea as the order-agent call: the function logs this request under
    // the id, so a failure line here can be matched to the server's.
    final requestId = newRequestId();
    try {
      final response = await _invoke(text, abort.future, headers: {'x-request-id': requestId})
          .timeout(requestTimeout);
      return TtsTransportResult(status: response.status, data: response.data);
    } on FunctionException catch (e) {
      debugPrint('[tts] request $requestId -> status ${e.status}');
      return TtsTransportResult(status: e.status, data: e.details);
    } on TimeoutException {
      if (!abort.isCompleted) abort.complete();
      debugPrint('[tts] request $requestId timed out after ${requestTimeout.inSeconds}s');
      return const TtsTransportResult(status: 408, data: null);
    }
  }
}
