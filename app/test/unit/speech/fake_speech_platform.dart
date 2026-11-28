import 'dart:convert';

import 'package:flutter/services.dart' show PlatformException;
// Transitive dependency of speech_to_text: the plugin's own platform seam.
// Swapping it for a fake lets tests drive the REAL SpeechToText plugin class
// (including its "only the first initialize() registers callbacks" behaviour,
// which is the root cause these tests guard against) with scripted events.
// ignore: depend_on_referenced_packages
import 'package:speech_to_text_platform_interface/speech_to_text_platform_interface.dart';

/// Stands in for the Android/Web recognizer. Records the calls the plugin
/// makes and lets a test emit status/result/error events exactly the way a
/// platform would (through the callbacks the plugin installs on it).
class FakeSpeechPlatform extends SpeechToTextPlatform {
  int initializeCalls = 0;
  int listenCalls = 0;
  int stopCalls = 0;
  int cancelCalls = 0;

  /// When true, `listen` fails the way a real platform error does.
  bool listenFails = false;

  @override
  Future<bool> initialize({debugLogging = false, List<SpeechConfigOption>? options}) async {
    initializeCalls++;
    return true;
  }

  @override
  Future<bool> listen({
    String? localeId,
    partialResults = true,
    onDevice = false,
    int listenMode = 0,
    sampleRate = 0,
    SpeechListenOptions? options,
  }) async {
    listenCalls++;
    if (listenFails) throw PlatformException(code: 'listen_failed', message: 'boom');
    return true;
  }

  @override
  Future<void> stop() async => stopCalls++;

  @override
  Future<void> cancel() async => cancelCalls++;

  void emitStatus(String status) => onStatus?.call(status);

  void emitResult(String words, {bool isFinal = false}) {
    onTextRecognition?.call(jsonEncode({
      'alternates': [
        {'recognizedWords': words, 'confidence': 0.9},
      ],
      'resultType': isFinal ? 2 : 0,
    }));
  }

  void emitError(String message, {bool permanent = true}) {
    onError?.call(jsonEncode({'errorMsg': message, 'permanent': permanent}));
  }
}
