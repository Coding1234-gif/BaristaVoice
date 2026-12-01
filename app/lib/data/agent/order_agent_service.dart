import '../../models/menu.dart';
import '../../models/order.dart';
import 'conversation_turn.dart';

/// Result of one conversational turn. [order] is always the FULL, up to
/// date order state — never a diff — so the client can render it directly
/// as the new source of truth.
class AgentTurnResult {
  final String reply;
  final Order order;
  final bool needsClarification;

  /// IDs of menu items this reply is actually about (recommended, described,
  /// answered a question about, or just added/changed) — never more than 4,
  /// already filtered server-side to ids that exist on this café's menu.
  /// Empty for a reply that isn't about any specific item(s). Drives the
  /// item cards shown below the conversation panel — see MentionedItemsStrip.
  final List<String> mentionedItemIds;

  /// True when the server produced no real answer for this turn (the AI
  /// provider was throttling or failed) and [reply] is just an apology. The
  /// exchange is then not a conversation turn: it must not enter the history
  /// sent with the next request, and [order] must not be adopted.
  final bool retryable;

  /// Server-side failure label for a [retryable] turn (e.g. `llm_timeout`,
  /// `llm_auth`, `llm_upstream`); null for a normal answer. For logging and
  /// diagnosis only — [reply] already carries the customer-facing wording.
  final String? errorCode;

  /// The id this request was sent with (`x-request-id`); the server logs its
  /// timing and any failure under the same id, so a line in the app's log can
  /// be matched to the function's. Null for results built without a request.
  final String? requestId;

  const AgentTurnResult({
    required this.reply,
    required this.order,
    this.needsClarification = false,
    this.mentionedItemIds = const [],
    this.retryable = false,
    this.errorCode,
    this.requestId,
  });
}

/// The order-agent request did not answer within the allowed time. Distinct
/// from other failures so the kiosk can say "that took too long" rather than
/// "something went wrong understanding that" — the customer's words were fine.
class OrderAgentTimeoutException implements Exception {
  final Duration after;
  const OrderAgentTimeoutException(this.after);

  @override
  String toString() => 'OrderAgentTimeoutException: no answer after ${after.inSeconds}s';
}

/// Why a request to the order agent threw, as far as the customer needs to
/// know: "check your connection" and "the service is down" call for
/// different advice than "something went wrong understanding that".
enum AgentFailure { timeout, offline, server, other }

AgentFailure classifyAgentError(Object error) {
  if (error is OrderAgentTimeoutException) return AgentFailure.timeout;
  // By name, not type: SocketException lives in dart:io (unavailable on the
  // web build) and the web's failed fetch surfaces as an http ClientException.
  final type = error.runtimeType.toString();
  if (type.contains('SocketException') || type.contains('ClientException') || type.contains('Handshake')) {
    return AgentFailure.offline;
  }
  if (type.contains('FunctionException')) return AgentFailure.server;
  return AgentFailure.other;
}

String agentFailureMessage(AgentFailure failure) {
  switch (failure) {
    case AgentFailure.timeout:
      return 'That took too long. Please try again — tap the mic or type.';
    case AgentFailure.offline:
      return "I can't reach the ordering service. Check your internet connection and try again.";
    case AgentFailure.server:
      return "The ordering service is having trouble right now. Please try again in a moment.";
    case AgentFailure.other:
      return 'Sorry, something went wrong understanding that. Could you try again?';
  }
}

/// Translates natural language into structured order state. Implementations
/// must never invent menu items, options or prices that aren't present in
/// the [CafeMenu] passed in — grounding against the menu is the whole point.
/// [cafeId] identifies which café's products the AI is even allowed to
/// consider; the app never decides recommendations for a café other than
/// the one currently selected.
abstract class OrderAgentService {
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  });
}
