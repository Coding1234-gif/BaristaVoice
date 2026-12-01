// Every call to the order-agent and tts-speak functions carries an
// `x-request-id`, so the app's log lines can be matched to the server's.
import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'package:barista_voice/data/agent/llm_order_agent_service.dart';
import 'package:barista_voice/data/tts/tts_transport.dart';
import 'package:barista_voice/models/menu.dart';
import 'package:barista_voice/models/order.dart';

const _menu = CafeMenu(cafeName: 'x', items: []);

Future<dynamic> _interpret(LlmOrderAgentService s) => s.interpret(
      cafeId: 'cafe-1',
      transcript: 'a latte',
      currentOrder: const Order(),
      menu: _menu,
      history: const [],
    );

final _ok = FunctionResponse(status: 200, data: {
  'reply': 'One latte.',
  'order': {'items': <Object>[]},
  'needsClarification': false,
});

final _idShape = RegExp(r'^[0-9a-f]{8}$');

void main() {
  group('order-agent', () {
    test('sends an x-request-id header and the result reports the same id', () async {
      Map<String, String>? seen;
      final service = LlmOrderAgentService.withInvoker((body, abort, {headers = const {}}) async {
        seen = headers;
        return _ok;
      });

      final result = await _interpret(service);

      expect(seen!['x-request-id'], matches(_idShape));
      expect(result.requestId, seen!['x-request-id']);
    });

    test('every request gets its own id', () async {
      final ids = <String>[];
      final service = LlmOrderAgentService.withInvoker((body, abort, {headers = const {}}) async {
        ids.add(headers['x-request-id']!);
        return _ok;
      });

      for (var i = 0; i < 20; i++) {
        await _interpret(service);
      }
      expect(ids.toSet().length, 20);
    });

    test('a failed request still propagates its error (the id is only logged)', () async {
      final service = LlmOrderAgentService.withInvoker(
        (body, abort, {headers = const {}}) async => throw const FunctionException(status: 500),
      );
      await expectLater(_interpret(service), throwsA(isA<FunctionException>()));
    });

    test('the id never goes in the request body (it is a header only)', () async {
      Map<String, dynamic>? sentBody;
      final service = LlmOrderAgentService.withInvoker((body, abort, {headers = const {}}) async {
        sentBody = body;
        return _ok;
      });
      await _interpret(service);
      expect(sentBody!.keys, isNot(contains('requestId')));
    });
  });

  group('tts-speak', () {
    test('sends an x-request-id header and returns the audio untouched', () async {
      Map<String, String>? seen;
      final transport = SupabaseTtsTransport.withInvoker((text, abort, {headers = const {}}) async {
        seen = headers;
        return FunctionResponse(status: 200, data: Uint8List.fromList([1, 2, 3]));
      });

      final result = await transport.invoke('Hello');

      expect(seen!['x-request-id'], matches(_idShape));
      expect(result.status, 200);
      expect(result.data, Uint8List.fromList([1, 2, 3]));
    });

    test('every chunk gets its own id', () async {
      final ids = <String>[];
      final transport = SupabaseTtsTransport.withInvoker((text, abort, {headers = const {}}) async {
        ids.add(headers['x-request-id']!);
        return FunctionResponse(status: 200, data: Uint8List.fromList([1]));
      });
      for (var i = 0; i < 10; i++) {
        await transport.invoke('chunk $i');
      }
      expect(ids.toSet().length, 10);
    });

    test('an error status is still returned as a result, with its details', () async {
      final transport = SupabaseTtsTransport.withInvoker(
        (text, abort, {headers = const {}}) async =>
            throw const FunctionException(status: 429, details: {'error': 'Too many speech requests.'}),
      );
      final result = await transport.invoke('Hello');
      expect(result.status, 429);
      expect((result.data as Map)['error'], 'Too many speech requests.');
    });

    test('a hung request aborts and reports 408', () async {
      Future<void>? abortSignal;
      final transport = SupabaseTtsTransport.withInvoker(
        (text, abort, {headers = const {}}) {
          abortSignal = abort;
          return Completer<FunctionResponse>().future;
        },
        requestTimeout: const Duration(milliseconds: 30),
      );
      final result = await transport.invoke('Hello');
      expect(result.status, 408);
      var aborted = false;
      unawaited(abortSignal!.then((_) => aborted = true));
      await Future<void>.delayed(Duration.zero);
      expect(aborted, isTrue);
    });
  });
}
