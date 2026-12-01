import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:barista_voice/features/kiosk/widgets/voice_error_banner.dart';

void main() {
  testWidgets('tells the customer the voice failed, points to the text, and Replay calls back', (tester) async {
    var replays = 0;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: VoiceErrorBanner(onReplay: () => replays++)),
    ));

    expect(find.textContaining("Couldn't play the voice reply"), findsOneWidget);
    expect(find.textContaining('text is above'), findsOneWidget);

    await tester.tap(find.text('Replay'));
    expect(replays, 1);
  });

  testWidgets('does not overflow on a narrow phone with large text', (tester) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    await tester.pumpWidget(MaterialApp(
      home: MediaQuery(
        data: const MediaQueryData(textScaler: TextScaler.linear(1.6)),
        child: Scaffold(body: Center(child: VoiceErrorBanner(onReplay: () {}))),
      ),
    ));
    expect(tester.takeException(), isNull);
  });
}
