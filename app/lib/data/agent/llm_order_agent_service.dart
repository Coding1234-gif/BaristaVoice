import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:uuid/uuid.dart';

import '../../models/menu.dart';
import '../../models/order.dart';
import 'conversation_turn.dart';
import 'order_agent_service.dart';

/// Calls the `order-agent` Supabase Edge Function, which holds the LLM API
/// key server-side and does the actual model call. The client never talks
/// to the LLM provider directly, and doesn't need to know which provider
/// (Gemini, Groq, ...) is currently active — that's a manual switch on the
/// server side via the LLM_PROVIDER/LLM_API_KEY secrets.
class LlmOrderAgentService implements OrderAgentService {
  /// How long the app waits for one turn. The function's own LLM deadline is
  /// 12s (`LLM_TIMEOUT_MS`) and a normal turn takes ~2-9s, so 20s only ever
  /// fires when the function or network is genuinely hung — and it stays
  /// above the server's deadline so the server's friendlier "took too long"
  /// reply wins when it can.
  static const Duration defaultRequestTimeout = Duration(seconds: 20);

  final Future<FunctionResponse> Function(
    Map<String, dynamic> body,
    Future<void> abortSignal, {
    Map<String, String> headers,
  }) _invoke;
  final Duration requestTimeout;

  LlmOrderAgentService(
    SupabaseClient client, {
    this.requestTimeout = defaultRequestTimeout,
  }) : _invoke = ((body, abortSignal, {headers = const {}}) => client.functions
            .invoke('order-agent', body: body, abortSignal: abortSignal, headers: headers));

  /// For tests: swaps the Supabase call for a fake transport.
  LlmOrderAgentService.withInvoker(
    this._invoke, {
    this.requestTimeout = defaultRequestTimeout,
  });

  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) async {
    // No `menu` in the request: the function fetches this café's own
    // published+available products itself and never trusts a client-supplied
    // product list for what the AI can recommend or price.
    // The abort signal makes a timed-out request actually stop (not just be
    // ignored), so an abandoned turn can't keep running or answer later.
    final abort = Completer<void>();
    // One short id per request, sent as `x-request-id`: the function logs its
    // timing and any failure under it, so the two logs can be matched.
    final requestId = newRequestId();
    final FunctionResponse response;
    try {
      response = await _invoke(
        {
          'cafeId': cafeId,
          'transcript': transcript,
          'currentOrder': currentOrder.toJson(),
          'history': history.map((h) => h.toJson()).toList(),
        },
        abort.future,
        headers: {'x-request-id': requestId},
      ).timeout(requestTimeout);
    } on TimeoutException {
      if (!abort.isCompleted) abort.complete();
      debugPrint('[agent] request $requestId timed out after ${requestTimeout.inSeconds}s');
      throw OrderAgentTimeoutException(requestTimeout);
    } catch (e) {
      debugPrint('[agent] request $requestId failed: ${e.runtimeType}');
      rethrow;
    }

    final data = response.data as Map<String, dynamic>;

    return AgentTurnResult(
      reply: data['reply'] as String,
      order: Order.fromJson(data['order'] as Map<String, dynamic>),
      needsClarification: data['needsClarification'] as bool? ?? false,
      mentionedItemIds: parseMentionedItemIds(data['mentionedItemIds']),
      retryable: data['retryable'] == true,
      errorCode: data['errorCode'] as String?,
      requestId: requestId,
    );
  }
}

/// A short, log-friendly id for one request (8 hex characters).
String newRequestId() => const Uuid().v4().substring(0, 8);

/// Reads the reply's optional `mentionedItemIds` without ever failing the
/// turn: it's a display-only hint, so a missing, non-list or partly
/// malformed value just means fewer (or no) cards — it must never cost the
/// customer their reply or their order update. Non-string entries are
/// dropped and repeats collapse, keeping the order the AI gave them in.
List<String> parseMentionedItemIds(Object? raw) {
  if (raw is! List) return const [];
  return raw.whereType<String>().where((id) => id.isNotEmpty).toSet().toList();
}
