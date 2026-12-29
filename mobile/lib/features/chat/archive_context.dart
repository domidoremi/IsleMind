import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/chat.dart' show ArchiveContextPreview;

Future<bool?> reviewArchiveContext(
  BuildContext context,
  ArchiveContextPreview preview, {
  required bool alreadyAttached,
}) => showDialog<bool>(
  context: context,
  builder: (context) => AlertDialog(
    title: const Text('核对迁入历史'),
    scrollable: true,
    content: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text('只将以下迁入问答随本次问题发送。'),
        const SizedBox(height: 8),
        Text('发送至：${preview.modelId}'),
        SelectableText(preview.baseUrl),
        for (final exchange in preview.exchanges) ...[
          const Divider(height: 24),
          SelectableText('你：${exchange.question}'),
          const SizedBox(height: 8),
          SelectableText('回复：${exchange.answer}'),
        ],
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context, false),
        child: Text(alreadyAttached ? '关闭' : '取消'),
      ),
      if (!alreadyAttached)
        FilledButton(
          onPressed: () => Navigator.pop(context, true),
          child: const Text('带入本次问题'),
        ),
    ],
  ),
);

class SelectedArchiveBar extends StatelessWidget {
  const SelectedArchiveBar({super.key, required this.preview, this.remove});

  final ArchiveContextPreview preview;
  final VoidCallback? remove;

  @override
  Widget build(BuildContext context) => Row(
    children: [
      Expanded(
        child: TextButton.icon(
          onPressed: () =>
              reviewArchiveContext(context, preview, alreadyAttached: true),
          icon: const Icon(Icons.history),
          label: Text(
            '待发：${preview.exchanges.length} 轮迁入历史',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ),
      IconButton(
        onPressed: remove,
        tooltip: '移除本次迁入历史',
        icon: const Icon(Icons.close),
      ),
    ],
  );
}
