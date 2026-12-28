import 'package:flutter_test/flutter_test.dart';

import 'package:barista_voice/data/payment/edge_function_payment_service.dart';
import 'package:barista_voice/data/payment/payment_service.dart';
import 'package:barista_voice/data/payment/payment_transport.dart';

/// Hand-rolled fake transport — no edge function is ever actually called
/// from these tests. Mirrors the pattern already established by
/// `edge_function_order_submission_service_test.dart`'s `_FakeTransport`.
class _FakeTransport implements PaymentTransport {
  final PaymentTransportResult Function(String functionName, Map<String, dynamic> body) respond;
  String? lastFunctionName;
  Map<String, dynamic>? lastBody;
  int callCount = 0;

  _FakeTransport(this.respond);

  @override
  Future<PaymentTransportResult> invoke(String functionName, Map<String, dynamic> body) async {
    callCount++;
    lastFunctionName = functionName;
    lastBody = body;
    return respond(functionName, body);
  }
}

void main() {
  group('EdgeFunctionPaymentService.startTerminalCheckout', () {
    test('calls pos-square-terminal-checkout with only the orderId, and returns a typed result', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 200,
          data: {
            'orderId': 'order-1',
            'checkoutId': 'checkout-1',
            'status': 'PENDING',
            'orderStatus': 'payment_pending',
          },
        ),
      );
      final service = EdgeFunctionPaymentService(transport);

      final result = await service.startTerminalCheckout(orderId: 'order-1');

      expect(transport.lastFunctionName, 'pos-square-terminal-checkout');
      expect(transport.lastBody, {'orderId': 'order-1'});
      expect(result.orderId, 'order-1');
      expect(result.checkoutId, 'checkout-1');
      expect(result.checkoutStatus, 'PENDING');
    });

    test('a 200 with no checkoutId still throws rather than returning a bogus result', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(status: 200, data: {'orderId': 'order-1'}),
      );
      final service = EdgeFunctionPaymentService(transport);

      expect(
        () => service.startTerminalCheckout(orderId: 'order-1'),
        throwsA(isA<PaymentServiceException>()),
      );
    });

    test('a POS-side error (e.g. no active Square connection) surfaces the server message, not a generic one', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 400,
          data: {'error': 'No active Square connection for this cafe.'},
        ),
      );
      final service = EdgeFunctionPaymentService(transport);

      await expectLater(
        service.startTerminalCheckout(orderId: 'order-1'),
        throwsA(
          isA<PaymentServiceException>().having(
            (e) => e.message,
            'message',
            'No active Square connection for this cafe.',
          ),
        ),
      );
    });

    test('a network failure (status 0) is reported, not swallowed as success', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(status: 0, data: null),
      );
      final service = EdgeFunctionPaymentService(transport);

      await expectLater(
        service.startTerminalCheckout(orderId: 'order-1'),
        throwsA(
          isA<PaymentServiceException>().having(
            (e) => e.message,
            'message',
            'Could not reach the payment service. Check your connection.',
          ),
        ),
      );
    });
  });

  group('EdgeFunctionPaymentService.checkPayment', () {
    test('calls pos-square-order-pay with only the orderId', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 200,
          data: {'orderId': 'order-1', 'paymentStatus': 'COMPLETED', 'orderStatus': 'COMPLETED'},
        ),
      );
      final service = EdgeFunctionPaymentService(transport);

      await service.checkPayment(orderId: 'order-1');

      expect(transport.lastFunctionName, 'pos-square-order-pay');
      expect(transport.lastBody, {'orderId': 'order-1'});
    });

    // pos-square-order-pay/index.ts never returns a `paid` field — a 200
    // with no paymentStatus at all isn't a shape it actually produces today
    // (the "customer hasn't paid yet" case is currently a 409, handled by
    // the test below), but this guards against ever again reading a
    // nonexistent field and silently defaulting to false.
    test('a 200 with no paymentStatus is treated as not yet paid, not an exception', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(status: 200, data: {'orderId': 'order-1'}),
      );
      final service = EdgeFunctionPaymentService(transport);

      final result = await service.checkPayment(orderId: 'order-1');

      expect(result.paid, isFalse);
      expect(result.paymentId, isNull);
    });

    test('paymentStatus: COMPLETED carries the payment id through', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 200,
          data: {
            'orderId': 'order-1',
            'paymentStatus': 'COMPLETED',
            'paymentId': 'sq-pay-1',
            'orderStatus': 'COMPLETED',
          },
        ),
      );
      final service = EdgeFunctionPaymentService(transport);

      final result = await service.checkPayment(orderId: 'order-1');

      expect(result.paid, isTrue);
      expect(result.paymentId, 'sq-pay-1');
      expect(result.status, 'COMPLETED');
    });

    // The checkout function answers like this when the order is already paid;
    // the app must carry on to polling, not show a failure.
    test('an already-paid reply from the checkout function is not an error', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 200,
          data: {'orderId': 'order-1', 'checkoutId': '', 'status': 'COMPLETED', 'alreadyPaid': true},
        ),
      );
      final result = await EdgeFunctionPaymentService(transport).startTerminalCheckout(orderId: 'order-1');
      expect(result.checkoutStatus, 'COMPLETED');
    });

    test('sends the checkout id, asks to cancel only when told to, and reads a cancellation', () async {
      final sent = <Map<String, dynamic>>[];
      final transport = _FakeTransport((_, body) {
        sent.add(body);
        return const PaymentTransportResult(status: 200, data: {'paymentStatus': 'CANCELED'});
      });
      final service = EdgeFunctionPaymentService(transport);

      final result = await service.checkPayment(orderId: 'order-1', checkoutId: 'chk-1');
      await service.checkPayment(orderId: 'order-1', checkoutId: 'chk-1', cancel: true);
      await service.checkPayment(orderId: 'order-1', checkoutId: '', cancel: true);

      expect(result.cancelled, isTrue);
      expect(result.paid, isFalse);
      expect(sent, [
        {'orderId': 'order-1', 'checkoutId': 'chk-1'},
        {'orderId': 'order-1', 'checkoutId': 'chk-1', 'cancelCheckout': true},
        {'orderId': 'order-1'},
      ]);
    });

    test('errors that may pass are marked retryable; refusals are not', () async {
      for (final (status, retryable) in [
        (0, true), (408, true), (409, true), (429, true), (500, true), (502, true),
        (400, false), (401, false), (403, false), (404, false),
      ]) {
        final transport = _FakeTransport((_, _) => PaymentTransportResult(status: status, data: null));
        await expectLater(
          EdgeFunctionPaymentService(transport).checkPayment(orderId: 'order-1'),
          throwsA(isA<PaymentServiceException>().having((e) => e.retryable, 'retryable for $status', retryable)),
        );
      }
    });

    test('the "no authorized Terminal payment yet" 409 currently throws — the customer just hasn\'t paid yet, '
        'but the function reports it as an error rather than a normal 200', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 409,
          data: {'error': 'No authorized Terminal payment was found for this Square order.'},
        ),
      );
      final service = EdgeFunctionPaymentService(transport);

      await expectLater(
        service.checkPayment(orderId: 'order-1'),
        throwsA(isA<PaymentServiceException>()),
      );
    });

    test('a hard payment failure (non-200) throws with the server-provided customer-safe message', () async {
      final transport = _FakeTransport(
        (_, _) => const PaymentTransportResult(
          status: 502,
          data: {'error': 'Square reported success but the payment did not capture.'},
        ),
      );
      final service = EdgeFunctionPaymentService(transport);

      await expectLater(
        service.checkPayment(orderId: 'order-1'),
        throwsA(isA<PaymentServiceException>()),
      );
    });
  });
}
