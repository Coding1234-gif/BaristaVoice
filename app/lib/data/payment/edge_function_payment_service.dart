import 'payment_service.dart';
import 'payment_transport.dart';

/// Interprets [PaymentTransport]'s raw status/data into typed results or
/// [PaymentServiceException]s — the pure logic half of this seam, matching
/// [EdgeFunctionOrderSubmissionService]'s split.
class EdgeFunctionPaymentService implements PaymentService {
  final PaymentTransport _transport;

  EdgeFunctionPaymentService(this._transport);

  @override
  Future<TerminalCheckoutResult> startTerminalCheckout({required String orderId}) async {
    final result = await _transport.invoke('pos-square-terminal-checkout', {'orderId': orderId});

    final data = result.data;
    if (result.status == 200 && data is Map) {
      final map = Map<String, dynamic>.from(data);
      final checkoutId = map['checkoutId'] as String?;
      if (checkoutId == null) {
        throw const PaymentServiceException('Could not start payment. Please try again.');
      }
      return TerminalCheckoutResult(
        orderId: map['orderId'] as String? ?? orderId,
        checkoutId: checkoutId,
        checkoutStatus: map['status'] as String?,
      );
    }

    throw PaymentServiceException(_messageFor(result));
  }

  @override
  Future<PaymentPollResult> checkPayment({required String orderId, String? checkoutId, bool cancel = false}) async {
    final hasCheckout = checkoutId != null && checkoutId.isNotEmpty;
    final result = await _transport.invoke('pos-square-order-pay', {
      'orderId': orderId,
      if (hasCheckout) 'checkoutId': checkoutId,
      if (hasCheckout && cancel) 'cancelCheckout': true,
    });

    final data = result.data;
    if (result.status == 200 && data is Map) {
      final map = Map<String, dynamic>.from(data);
      return PaymentPollResult(
        paid: map['paymentStatus'] == 'COMPLETED',
        paymentId: map['paymentId'] as String?,
        status: map['orderStatus'] as String?,
        cancelled: map['paymentStatus'] == 'CANCELED',
      );
    }

    // 400/401/403/404 will not change by asking again. Anything else (no
    // connection, timeout, rate limit, server or Square trouble, and the 409
    // that older deployments send for "not paid yet") might.
    throw PaymentServiceException(
      _messageFor(result),
      retryable: !const {400, 401, 403, 404}.contains(result.status),
    );
  }

  String _messageFor(PaymentTransportResult result) {
    final data = result.data;
    if (data is Map && data['error'] is String) {
      return data['error'] as String;
    }
    if (result.status == 0) {
      return 'Could not reach the payment service. Check your connection.';
    }
    if (result.status == 408) {
      return 'The payment service took too long to respond. Please try again.';
    }
    return 'Could not complete the payment. Please try again.';
  }
}
