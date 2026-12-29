import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/library_page.dart';
import 'package:rsfl/src/rust/api/library.dart';

/// The only action offered for an archived citation is reading the saved
/// excerpt. A live local citation can open its exact checked source revision.
class ChatSourceLink extends StatelessWidget {
  const ChatSourceLink({super.key, required this.source});
  final ChatSource source;
  @override
  Widget build(BuildContext context) => TextButton.icon(
    onPressed: () => Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => LibrarySourcePage(
          workspaceId: source.workspaceId,
          itemId: source.itemId,
          expectedRevision: source.revision,
          offset: source.offset,
          excerpt: source.excerpt,
        ),
      ),
    ),
    icon: const Icon(Icons.menu_book_outlined),
    label: Text('查看原文：${source.title}'),
  );
}

class SelectedSourceBar extends StatelessWidget {
  const SelectedSourceBar({
    super.key,
    required this.source,
    required this.remove,
  });
  final ChatSource source;
  final VoidCallback? remove;
  @override
  Widget build(BuildContext context) => Row(
    children: [
      Expanded(
        child: TextButton.icon(
          onPressed: () => showDialog<void>(
            context: context,
            builder: (context) => AlertDialog(
              title: Text(source.title),
              content: SingleChildScrollView(
                child: SelectableText(source.excerpt),
              ),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(context),
                  child: const Text('关闭'),
                ),
              ],
            ),
          ),
          icon: const Icon(Icons.format_quote),
          label: Text(
            '随本次问题发送：${source.title}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ),
      IconButton(
        onPressed: remove,
        tooltip: '移除本次引用',
        icon: const Icon(Icons.close),
      ),
    ],
  );
}
