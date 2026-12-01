import 'package:flutter/material.dart';

/// Shown when the spoken version of a reply failed (M3). The reply text is
/// already on screen, so the customer isn't blocked — this just explains why
/// nothing was heard (or only part of it was) and offers to try the voice
/// again, instead of leaving them waiting for audio that isn't coming.
class VoiceErrorBanner extends StatelessWidget {
  final VoidCallback onReplay;

  const VoiceErrorBanner({super.key, required this.onReplay});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final color = theme.colorScheme.onErrorContainer;

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
      decoration: BoxDecoration(
        color: theme.colorScheme.errorContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(Icons.volume_off, color: color, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              "Couldn't play the voice reply — the text is above.",
              style: TextStyle(color: color),
            ),
          ),
          const SizedBox(width: 4),
          TextButton(onPressed: onReplay, child: const Text('Replay')),
        ],
      ),
    );
  }
}
