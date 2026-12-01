import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';

import 'package:flutter_test/flutter_test.dart';

import 'package:barista_voice/data/tts/elevenlabs_tts_service.dart';
import 'package:barista_voice/data/tts/tts_service.dart';
import 'package:barista_voice/data/tts/tts_transport.dart';

/// Hand-rolled fake transport — the ElevenLabs API is never called from
/// these tests. Mirrors what `SupabaseTtsTransport` would return for each
/// scenario without touching Supabase or the network.
class _FakeTransport implements TtsTransport {
  final TtsTransportResult Function(String text) respond;
  String? lastText;
  int callCount = 0;

  _FakeTransport(this.respond);

  @override
  Future<TtsTransportResult> invoke(String text) async {
    callCount++;
    lastText = text;
    return respond(text);
  }
}

void main() {
  timeoutTests();
  retryClassificationTests();
  group('ElevenLabsTtsService.textToSpeech', () {
    test('returns audio bytes on a successful call', () async {
      final audioBytes = Uint8List.fromList([1, 2, 3, 4]);
      final transport = _FakeTransport(
        (text) => TtsTransportResult(status: 200, data: audioBytes),
      );
      final service = ElevenLabsTtsService(transport);

      final result = await service.textToSpeech('One oat latte, coming up!');

      expect(result, audioBytes);
      expect(transport.lastText, 'One oat latte, coming up!');
      expect(transport.callCount, 1);
    });

    test('trims text before sending it', () async {
      final audioBytes = Uint8List.fromList([9]);
      final transport = _FakeTransport(
        (text) => TtsTransportResult(status: 200, data: audioBytes),
      );
      final service = ElevenLabsTtsService(transport);

      await service.textToSpeech('  hello  ');

      expect(transport.lastText, 'hello');
    });

    test('throws without calling the transport for empty text', () async {
      final transport = _FakeTransport(
        (text) => throw StateError('should not be called'),
      );
      final service = ElevenLabsTtsService(transport);

      await expectLater(
        () => service.textToSpeech(''),
        throwsA(isA<TtsException>()),
      );
      await expectLater(
        () => service.textToSpeech('   '),
        throwsA(isA<TtsException>()),
      );
      expect(transport.callCount, 0);
    });

    test('surfaces the server error message for missing configuration', () async {
      final transport = _FakeTransport(
        (text) => const TtsTransportResult(
          status: 500,
          data: {'error': 'ELEVENLABS_API_KEY is not configured on the server.'},
        ),
      );
      final service = ElevenLabsTtsService(transport);

      await expectLater(
        () => service.textToSpeech('hi'),
        throwsA(
          isA<TtsException>().having(
            (e) => e.message,
            'message',
            'ELEVENLABS_API_KEY is not configured on the server.',
          ),
        ),
      );
    });

    test('maps a rate-limit status to a friendly message', () async {
      final transport = _FakeTransport(
        (text) => const TtsTransportResult(status: 429, data: null),
      );
      final service = ElevenLabsTtsService(transport);

      await expectLater(
        () => service.textToSpeech('hi'),
        throwsA(
          isA<TtsException>().having(
            (e) => e.message,
            'message',
            contains('rate limited'),
          ),
        ),
      );
    });

    test('maps a network failure (status 0) to a connectivity message', () async {
      final transport = _FakeTransport(
        (text) => const TtsTransportResult(status: 0, data: null),
      );
      final service = ElevenLabsTtsService(transport);

      await expectLater(
        () => service.textToSpeech('hi'),
        throwsA(
          isA<TtsException>().having(
            (e) => e.message,
            'message',
            contains('connection'),
          ),
        ),
      );
    });

    test('rejects an empty audio response from a provider error', () async {
      final transport = _FakeTransport(
        (text) => TtsTransportResult(status: 200, data: Uint8List(0)),
      );
      final service = ElevenLabsTtsService(transport);

      await expectLater(
        () => service.textToSpeech('hi'),
        throwsA(isA<TtsException>()),
      );
    });

    test(
        'streaming (chunk-by-chunk) failure: an error on a later chunk '
        'still surfaces as a TtsException', () async {
      // Mirrors what TtsPlaybackController does for a long reply split into
      // multiple chunks by chunkTextForSpeech: request each chunk in turn
      // and stop as soon as one fails.
      var call = 0;
      final transport = _FakeTransport((text) {
        call++;
        if (call == 1) {
          return TtsTransportResult(status: 200, data: Uint8List.fromList([1]));
        }
        return const TtsTransportResult(
          status: 502,
          data: {'error': 'The speech provider returned an error.'},
        );
      });
      final service = ElevenLabsTtsService(transport);

      final firstChunkBytes = await service.textToSpeech('First sentence.');
      expect(firstChunkBytes, isNotEmpty);

      await expectLater(
        () => service.textToSpeech('Second sentence.'),
        throwsA(isA<TtsException>()),
      );
      expect(transport.callCount, 2);
    });
  });
}

class _HangingTransport implements TtsTransport {
  @override
  Future<TtsTransportResult> invoke(String text) => Completer<TtsTransportResult>().future;
}

void timeoutTests() {
  group('ElevenLabsTtsService timeouts', () {
    test('a transport that never answers throws a TtsException at the deadline', () {
      fakeAsync((async) {
        final service = ElevenLabsTtsService(_HangingTransport(), requestTimeout: const Duration(seconds: 14));
        Object? error;
        service.textToSpeech('Hello').catchError((Object e) {
          error = e;
          return Uint8List(0);
        });

        async.elapse(const Duration(seconds: 13));
        expect(error, isNull);
        async.elapse(const Duration(seconds: 2));

        expect(error, isA<TtsException>());
        expect((error as TtsException).message, contains('took too long'));
      });
    });

    test('the server\'s structured 504 / the transport\'s 408 read as "took too long", not a generic failure', () async {
      for (final status in [408, 504]) {
        final service = ElevenLabsTtsService(
          _FakeTransport((text) => TtsTransportResult(status: status, data: null)),
        );
        await expectLater(
          service.textToSpeech('Hello'),
          throwsA(isA<TtsException>().having((e) => e.message, 'message', contains('took too long'))),
        );
      }
    });
  });
}

/// M3: only momentary failures are marked worth one retry.
void retryClassificationTests() {
  group('which failures are retryable', () {
    Future<TtsException> failWith(TtsTransportResult r) async {
      final service = ElevenLabsTtsService(_FakeTransport((_) => r));
      try {
        await service.textToSpeech('hi');
      } on TtsException catch (e) {
        return e;
      }
      fail('expected a TtsException');
    }

    test('no connection (0) and provider unavailable (502, 503) are retryable', () async {
      for (final status in [0, 502, 503]) {
        expect((await failWith(TtsTransportResult(status: status, data: null))).retryable, isTrue,
            reason: 'status $status');
      }
    });

    test('timeouts, rate limits, config errors and bad requests are NOT retryable', () async {
      for (final status in [408, 504, 429, 500, 400, 401, 403, 404]) {
        expect((await failWith(TtsTransportResult(status: status, data: null))).retryable, isFalse,
            reason: 'status $status');
      }
    });

    test('an empty audio response is not retryable', () async {
      final e = await failWith(TtsTransportResult(status: 200, data: Uint8List(0)));
      expect(e.retryable, isFalse);
    });

    test('the client-side backstop timeout is not retryable', () async {
      final service = ElevenLabsTtsService(
        _HangingTransport(),
        requestTimeout: const Duration(milliseconds: 20),
      );
      await expectLater(
        service.textToSpeech('hi'),
        throwsA(isA<TtsException>().having((e) => e.retryable, 'retryable', isFalse)),
      );
    });
  });
}
