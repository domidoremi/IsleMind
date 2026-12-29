import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

/// Selectable content for a finished reply. Only closed, standalone fences
/// are interpreted; everything else stays local, literal text.
class ReplyContent extends StatelessWidget {
  const ReplyContent({super.key, required this.text, required this.style});

  final String text;
  final TextStyle? style;

  static final _fence = RegExp(
    r'^ {0,3}(`{3,}|~{3,})([^\r\n]*)',
    multiLine: true,
  );
  static final _language = RegExp(r'^[A-Za-z0-9_+.#-]*$');
  // A single imported message can contain thousands of tiny fences. Keep the
  // whole text selectable rather than creating an unbounded number of controls.
  static const _maxCodeBlocks = 64;

  // A block boundary replaces one line break. Preserve other line breaks,
  // indentation and trailing spaces (including in the copied code).
  int _beforeBreak(int end, int start) {
    if (end > start && text.codeUnitAt(end - 1) == 10) end--;
    if (end > start && text.codeUnitAt(end - 1) == 13) end--;
    return end;
  }

  int _afterBreak(int end) {
    if (end < text.length && text.codeUnitAt(end) == 13) end++;
    if (end < text.length && text.codeUnitAt(end) == 10) end++;
    return end;
  }

  @override
  Widget build(BuildContext context) {
    if (!text.contains('```') && !text.contains('~~~')) {
      return SelectableText(text, style: style);
    }
    final parts = <Widget>[];
    var plainStart = 0;
    var blocks = 0;
    RegExpMatch? opening;
    for (final line in _fence.allMatches(text)) {
      final marker = line[1]!;
      final info = line[2]!.trim();
      if (opening == null) {
        // An inline backtick span is not an opening fence.
        if (marker.startsWith('`') && info.contains('`')) continue;
        opening = line;
        continue;
      }
      final opener = opening[1]!;
      if (info.isNotEmpty ||
          marker[0] != opener[0] ||
          marker.length < opener.length) {
        continue;
      }
      final language = opening[2]!.trim();
      if (_language.hasMatch(language)) {
        if (++blocks > _maxCodeBlocks) {
          return SelectableText(text, style: style);
        }
        final plainEnd = _beforeBreak(opening.start, plainStart);
        if (plainEnd > plainStart) {
          parts.add(
            SelectableText(text.substring(plainStart, plainEnd), style: style),
          );
        }
        final start = _afterBreak(opening.end);
        parts.add(
          _CodeBlock(
            text.substring(start, _beforeBreak(line.start, start)),
            language,
            style,
          ),
        );
        plainStart = _afterBreak(line.end);
      }
      opening = null;
    }
    if (parts.isEmpty) return SelectableText(text, style: style);
    if (plainStart < text.length) {
      parts.add(SelectableText(text.substring(plainStart), style: style));
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: parts,
    );
  }
}

class _CodeBlock extends StatelessWidget {
  const _CodeBlock(this.code, this.language, this.style);

  final String code;
  final String language;
  final TextStyle? style;

  Future<void> _copy(BuildContext context) async {
    var message = '代码已复制。';
    try {
      await Clipboard.setData(ClipboardData(text: code));
    } catch (_) {
      message = '未能复制，请长按代码选择复制。';
    }
    if (context.mounted) {
      ScaffoldMessenger.maybeOf(context)
          ?.showSnackBar(SnackBar(content: Text(message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: colors.surfaceContainerLow,
          border: Border.all(color: colors.outlineVariant),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Wrap(
                spacing: 8,
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    language.isEmpty ? '代码' : language,
                    style: theme.textTheme.labelMedium,
                  ),
                  TextButton(
                    onPressed: code.isEmpty ? null : () => _copy(context),
                    child: const Text('复制代码'),
                  ),
                ],
              ),
              SelectableText(
                code,
                style: (style ?? theme.textTheme.bodyMedium)?.copyWith(
                  fontFamily: 'monospace',
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
