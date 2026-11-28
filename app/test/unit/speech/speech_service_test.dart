import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:speech_to_text/speech_to_text.dart' as stt;
// ignore: depend_on_referenced_packages
import 'package:speech_to_text_platform_interface/speech_to_text_platform_interface.dart';

import 'package:barista_voice/data/speech/speech_service.dart';

import 'fake_speech_platform.dart';

/// Records what one "owner" (in the app: one KioskController) hears.
class _Owner {
  final String name;
  final statuses = <String>[];
  final errors = <String>[];
  final results = <String>[];
  _Owner(this.name);
}

class _Harness {
  final FakeSpeechPlatform platform;
  final SpeechService service;
  final FakeAsync async;
  _Harness(this.platform, this.service, this.async);

  /// Runs [f] to completion inside the fake-async zone and returns its value.
  T settle<T>(Future<T> f) {
    T? value;
    Object? error;
    var done = false;
    f.then((v) {
      value = v;
      done = true;
    }, onError: (Object e) {
      error = e;
      done = true;
    });
    async.flushMicrotasks();
    expect(done, isTrue, reason: 'future did not complete');
    if (error != null) throw error!;
    return value as T;
  }

  bool init(_Owner o) => settle(service.initialize(
        owner: o,
        onStatus: o.statuses.add,
        onError: o.errors.add,
      ));

  bool listen(_Owner o, {Duration listenFor = const Duration(seconds: 12)}) =>
      settle(service.startListening(
        owner: o,
        listenFor: listenFor,
        onResult: (text, isFinal) => o.results.add(isFinal ? '$text!' : text),
      ));
}

/// Each test gets a brand-new plugin instance (the real class, via
/// `withMethodChannel`, not the process-wide singleton) wired to a fake
/// platform, inside fake time — plugin timers and the service watchdog run on
/// the test's clock.
void _test(String name, void Function(_Harness h) body) {
  test(name, () {
    final platform = FakeSpeechPlatform();
    SpeechToTextPlatform.instance = platform;
    fakeAsync((async) {
      final service = SpeechService(
        speech: stt.SpeechToText.withMethodChannel(),
        requestPermission: () async => true,
        isPermissionPermanentlyDeniedCheck: () async => false,
      );
      body(_Harness(platform, service, async));
    });
  });
}

void main() {
  group('root cause (characterisation of the plugin)', () {
    test('speech_to_text keeps only the FIRST initialize() callbacks', () {
      final platform = FakeSpeechPlatform();
      SpeechToTextPlatform.instance = platform;
      fakeAsync((async) {
        final plugin = stt.SpeechToText.withMethodChannel();
        final first = <String>[];
        final second = <String>[];
        plugin.initialize(onStatus: first.add);
        async.flushMicrotasks();
        plugin.initialize(onStatus: second.add);
        async.flushMicrotasks();

        platform.emitStatus('listening');

        expect(first, ['listening']);
        expect(second, isEmpty, reason: 'this is why handing the plugin a controller\'s closures broke after a rebuild');
        expect(platform.initializeCalls, 1);
      });
    });
  });

  group('ownership', () {
    _test('a new owner receives events after taking over; the old one hears nothing; plugin initialised once', (h) {
      final a = _Owner('A');
      final b = _Owner('B');

      expect(h.init(a), isTrue);
      expect(h.listen(a), isTrue);
      h.platform.emitStatus('listening');
      expect(a.statuses, ['listening']);

      // The café/menu changed: a new controller initialises the SAME service.
      expect(h.init(b), isTrue);
      expect(h.platform.initializeCalls, 1, reason: 'the plugin must not be re-initialised');
      expect(h.platform.cancelCalls, 1, reason: 'taking over closes the previous owner\'s open session');

      expect(h.listen(b), isTrue);
      h.platform.emitStatus('listening');
      h.platform.emitResult('a latte');
      h.platform.emitStatus('notListening');

      expect(b.statuses, ['listening', 'notListening']);
      expect(b.results, ['a latte']);
      expect(a.statuses, ['listening'], reason: 'the replaced owner must not hear anything new');
      expect(a.results, isEmpty);
    });

    _test('detach removes the handlers and closes the microphone', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');

      h.service.detach(a);

      expect(h.platform.cancelCalls, 1);
      expect(h.service.hasActiveSession, isFalse);
      h.platform.emitResult('late words');
      h.platform.emitStatus('notListening');
      h.platform.emitError('error_no_match');
      expect(a.results, isEmpty);
      expect(a.statuses, ['listening']);
      expect(a.errors, isEmpty);
    });

    _test('a replaced owner detaching later does not disturb the new owner', (h) {
      final a = _Owner('A');
      final b = _Owner('B');
      h.init(a);
      h.init(b);
      h.listen(b);
      h.platform.emitStatus('listening');

      h.service.detach(a); // the old controller's dispose, running late

      expect(h.service.hasActiveSession, isTrue);
      h.platform.emitResult('still here');
      expect(b.results, ['still here']);
    });

    _test('a replaced owner cannot start, stop or cancel anything', (h) {
      final a = _Owner('A');
      final b = _Owner('B');
      h.init(a);
      h.init(b);
      h.listen(b);

      expect(h.listen(a), isFalse, reason: 'stale owner must not start a session');
      expect(h.platform.listenCalls, 1);

      h.settle(h.service.stop(a));
      h.settle(h.service.cancel(a));
      expect(h.platform.stopCalls, 0);
      expect(h.platform.cancelCalls, 0);
      expect(h.service.hasActiveSession, isTrue);
    });
  });

  group('sessions', () {
    _test('a terminal status from the previous recognizer, before the new session\'s own "listening", is dropped', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');
      h.settle(h.service.stop(a));

      h.listen(a); // new session
      h.platform.emitStatus('notListening'); // leftover from the old one
      expect(a.statuses, ['listening'], reason: 'only the first session\'s "listening"');

      h.platform.emitStatus('listening'); // the new session's own
      h.platform.emitResult('flat white');
      h.platform.emitStatus('notListening');
      expect(a.statuses, ['listening', 'listening', 'notListening']);
      expect(a.results, ['flat white']);
    });

    _test('results that arrive after stop() are discarded', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');
      h.platform.emitResult('a latte');

      h.settle(h.service.stop(a));
      h.platform.emitResult('a latte please', isFinal: true); // the final stop() triggers

      expect(a.results, ['a latte']);
    });

    _test('starting a new session while one is open cancels the old one and drops its events', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');

      h.listen(a); // e.g. tapped again while the old recognizer was winding down
      expect(h.platform.cancelCalls, 1);

      h.platform.emitStatus('notListening'); // the old session's end
      expect(a.statuses, ['listening']);
      h.platform.emitStatus('listening');
      h.platform.emitResult('oat milk');
      expect(a.results, ['oat milk']);
    });

    _test('"done" after "notListening" is not delivered twice', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');
      h.platform.emitStatus('notListening');
      h.platform.emitStatus('notListening');

      expect(a.statuses, ['listening', 'notListening']);
      expect(h.service.hasActiveSession, isFalse);
    });

    _test('listen() failing leaves no session behind and surfaces the error', (h) {
      final a = _Owner('A');
      h.init(a);
      h.platform.listenFails = true;

      expect(() => h.listen(a), throwsA(isA<stt.ListenFailedException>()));
      expect(h.service.hasActiveSession, isFalse);

      // …and the service is usable again afterwards.
      h.platform.listenFails = false;
      expect(h.listen(a), isTrue);
    });
  });

  group('stopping and errors', () {
    _test('stop(owner) ends the session, stops the recognizer and ignores later events', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');

      h.settle(h.service.stop(a));

      expect(h.platform.stopCalls, 1);
      expect(h.service.hasActiveSession, isFalse);
      h.platform.emitStatus('notListening');
      expect(a.statuses, ['listening']);
    });

    _test('cancel(owner) cancels the recognizer', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.settle(h.service.cancel(a));
      expect(h.platform.cancelCalls, 1);
      expect(h.service.hasActiveSession, isFalse);
    });

    _test('an error is delivered once, closes the session and releases the recognizer; a new session then works', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a);
      h.platform.emitStatus('listening');

      h.platform.emitError('error_network', permanent: false);
      h.async.flushMicrotasks();

      expect(a.errors, ['error_network']);
      expect(h.service.hasActiveSession, isFalse);
      expect(h.platform.cancelCalls, greaterThanOrEqualTo(1));

      // Trailing events from the failed session go nowhere.
      h.platform.emitError('error_aborted');
      h.platform.emitStatus('notListening');
      expect(a.errors, ['error_network']);

      // Recovery: the next tap works normally.
      expect(h.listen(a), isTrue);
      h.platform.emitStatus('listening');
      h.platform.emitResult('a cappuccino');
      expect(a.results, ['a cappuccino']);
    });

    _test('watchdog: a session that never reports an end is closed and reported as "done"', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a, listenFor: const Duration(seconds: 5));
      h.platform.emitStatus('listening');
      h.platform.emitResult('a lat');

      // Plugin timers stop it at listenFor, but the platform says nothing.
      h.async.elapse(const Duration(seconds: 5) + SpeechService.watchdogGrace + const Duration(milliseconds: 1));

      expect(a.statuses, ['listening', 'done']);
      expect(h.service.hasActiveSession, isFalse);
      expect(h.platform.cancelCalls, greaterThanOrEqualTo(1));
    });

    _test('watchdog does not fire for a session that ended normally', (h) {
      final a = _Owner('A');
      h.init(a);
      h.listen(a, listenFor: const Duration(seconds: 5));
      h.platform.emitStatus('listening');
      h.platform.emitStatus('notListening');

      h.async.elapse(const Duration(seconds: 30));

      expect(a.statuses, ['listening', 'notListening']);
    });
  });
}
