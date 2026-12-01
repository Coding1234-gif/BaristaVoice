import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

/// Raw result of calling the `create-order` edge function, before
/// [OrderSubmissionService] turns it into a typed result or an
/// [OrderSubmissionException]. Kept as its own seam (same pattern as
/// `TtsTransport`/`TtsTransportResult`) so the service can be unit tested
/// with a hand-rolled fake instead of a real [SupabaseClient].
class OrderSubmissionTransportResult {
  final int status;
  final Object? data;

  const OrderSubmissionTransportResult({required this.status, required this.data});
}

abstract class OrderSubmissionTransport {
  Future<OrderSubmissionTransportResult> invoke(Map<String, dynamic> body);
}

/// Calls the `create-order` Supabase Edge Function the same way
/// [SupabaseTtsTransport] calls `tts-speak` — no Authorization/JWT is
/// required (this is a customer-facing endpoint, not an admin one; there is
/// no customer login in this app), and every privileged operation (writing
/// `orders`, computing prices, submitting to Square) happens entirely
/// server-side. The client only ever sends the customer's selections —
/// never a price, never a POS id.
class SupabaseOrderSubmissionTransport implements OrderSubmissionTransport {
  final Future<FunctionResponse> Function(Map<String, dynamic> body, Future<void> abortSignal) _invoke;

  /// How long confirming may take before the app gives up. create-order also
  /// relays the order to the café's POS, so this is generous; without any
  /// limit a hung request left the kiosk on "submitting" forever with no way
  /// to retry. Giving up is safe: the same idempotency key is reused on the
  /// next tap, so a retry can never create a second order.
  final Duration requestTimeout;

  SupabaseOrderSubmissionTransport(SupabaseClient client, {this.requestTimeout = const Duration(seconds: 35)})
      : _invoke = ((body, abortSignal) =>
            client.functions.invoke('create-order', body: body, abortSignal: abortSignal));

  /// For tests: swaps the Supabase call for a fake.
  SupabaseOrderSubmissionTransport.withInvoker(this._invoke, {this.requestTimeout = const Duration(seconds: 35)});

  @override
  Future<OrderSubmissionTransportResult> invoke(Map<String, dynamic> body) async {
    final abort = Completer<void>();
    try {
      final response = await _invoke(body, abort.future).timeout(requestTimeout);
      return OrderSubmissionTransportResult(status: response.status, data: response.data);
    } on FunctionException catch (e) {
      return OrderSubmissionTransportResult(status: e.status, data: e.details);
    } on TimeoutException {
      if (!abort.isCompleted) abort.complete();
      debugPrint('[order] confirmation timed out after ${requestTimeout.inSeconds}s');
      return const OrderSubmissionTransportResult(status: 408, data: null);
    }
  }
}
