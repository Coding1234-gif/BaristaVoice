import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'package:barista_voice/data/agent/llm_order_agent_service.dart';
import 'package:barista_voice/data/agent/order_agent_service.dart';
import 'package:barista_voice/models/menu.dart';
import 'package:barista_voice/models/order.dart';

const _menu = CafeMenu(cafeName: 'x', items: []);

Future<AgentTurnResult> _interpret(LlmOrderAgentService s) => s.interpret(
      cafeId: 'cafe-1',
      transcript: 'a latte',
      currentOrder: const Order(),
      menu: _menu,
      history: const [],
    );

void main() {
  test('a hung order-agent request throws OrderAgentTimeoutException at the deadline and aborts the HTTP call', () {
    fakeAsync((async) {
      Future<void>? abortSignal;
      final service = LlmOrderAgentService.withInvoker(
        (body, abort, {headers = const {}}) {
          abortSignal = abort;
          return Completer<FunctionResponse>().future; // never answers
        },
        requestTimeout: const Duration(seconds: 20),
      );

      Object? error;
      _interpret(service).catchError((Object e) {
        error = e;
        return const AgentTurnResult(reply: '', order: Order());
      });

      async.elapse(const Duration(seconds: 19));
      expect(error, isNull, reason: 'not before the deadline');

      var aborted = false;
      abortSignal!.then((_) => aborted = true);
      async.elapse(const Duration(seconds: 2));

      expect(error, isA<OrderAgentTimeoutException>());
      expect(aborted, isTrue, reason: 'the in-flight request is actually cancelled, not just ignored');
    });
  });

  test('a normal answer is unaffected and the abort signal is never fired', () {
    fakeAsync((async) {
      Future<void>? abortSignal;
      final service = LlmOrderAgentService.withInvoker(
        (body, abort, {headers = const {}}) {
          abortSignal = abort;
          return Future.value(FunctionResponse(status: 200, data: {
            'reply': 'One latte.',
            'order': {'items': <Object>[]},
          }));
        },
      );

      AgentTurnResult? result;
      _interpret(service).then((r) => result = r);
      async.flushMicrotasks();
      async.elapse(const Duration(minutes: 1));

      var aborted = false;
      abortSignal!.then((_) => aborted = true);
      async.flushMicrotasks();

      expect(result?.reply, 'One latte.');
      expect(aborted, isFalse);
    });
  });

  test('a structured server timeout (retryable reply) is passed through, not treated as a client timeout', () async {
    final service = LlmOrderAgentService.withInvoker((body, abort, {headers = const {}}) async => FunctionResponse(status: 200, data: {
          'reply': 'Sorry, that took too long on my side. Could you try that again?',
          'order': {'items': <Object>[]},
          'needsClarification': true,
          'retryable': true,
          'errorCode': 'llm_timeout',
        }));

    final result = await _interpret(service);

    expect(result.retryable, isTrue);
    expect(result.reply, contains('took too long'));
  });
}
