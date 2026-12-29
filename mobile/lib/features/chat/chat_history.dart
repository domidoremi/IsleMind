import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';

import 'chat_controller.dart';
import 'chat_sources.dart';
import 'reply_content.dart';

class ChatHistory extends StatefulWidget {
  const ChatHistory({super.key, required this.chat});

  final ChatController chat;

  @override
  State<ChatHistory> createState() => _ChatHistoryState();
}

class _ChatHistoryState extends State<ChatHistory> {
  static const _center = ValueKey('recent-turns');
  final _scroll = ScrollController(keepScrollOffset: false);
  late int _anchorId;
  bool _following = true;
  bool _jumpScheduled = false;
  bool _jumpingToLatest = false;

  @override
  void initState() {
    super.initState();
    _anchorId = widget.chat.turns.first.id;
    _scheduleFollow();
  }

  void _scheduleFollow() {
    if (!_following || _jumpScheduled) return;
    _jumpScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _jumpScheduled = false;
      if (!mounted || !_following || !_scroll.hasClients) return;
      final position = _scroll.position;
      if (position.hasContentDimensions && position.extentAfter > 0.5) {
        _jumpingToLatest = true;
        try {
          _scroll.jumpTo(position.maxScrollExtent);
        } finally {
          _jumpingToLatest = false;
        }
      }
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  bool _onScroll(ScrollNotification event) {
    if (event.depth != 0 || !_following || _jumpingToLatest) return false;
    final metrics = event.metrics;
    final movingUp =
        event is ScrollUpdateNotification &&
        (event.scrollDelta ?? 0) < 0 &&
        !metrics.outOfRange &&
        metrics.extentAfter > 0.5;
    if (movingUp ||
        (event is UserScrollNotification &&
            event.direction == ScrollDirection.forward &&
            metrics.pixels > metrics.minScrollExtent)) {
      _pauseFollowing();
    }
    return false;
  }

  void _pauseFollowing() {
    if (_following) setState(() => _following = false);
  }

  Future<void> _loadEarlier() {
    _pauseFollowing();
    return widget.chat.loadEarlier();
  }

  void _returnToLatest() {
    setState(() => _following = true);
    _scheduleFollow();
  }

  Future<void> _reedit(ChatTurn turn) async {
    final edit = widget.chat.prepareQuestionEdit(turn);
    if (edit == null) return;
    if (edit.hasDraft || edit.hasSource || edit.hasArchive) {
      final replace = await showDialog<bool>(
        context: context,
        builder: (dialog) {
          final keyboard = MediaQuery.viewInsetsOf(dialog).bottom;
          final compact =
              keyboard > 0 && MediaQuery.sizeOf(dialog).height - keyboard < 180;
          return AlertDialog(
            scrollable: true,
            insetPadding: compact
                ? const EdgeInsets.symmetric(horizontal: 16, vertical: 4)
                : null,
            actionsPadding: compact
                ? const EdgeInsets.symmetric(horizontal: 16)
                : null,
            title: const Text('把原问题放回输入框？'),
            content: Text(
              '${edit.hasDraft ? '现有草稿会被替换。' : ''}'
              '${edit.hasSource ? '当前待发引用会被移除。' : ''}'
              '${edit.hasArchive ? '当前待发的迁入历史会被移除。' : ''}'
              '只放回问题文字，不会发送。',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialog, false),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(dialog, true),
                child: const Text('放入原问题'),
              ),
            ],
          );
        },
      );
      if (replace != true ||
          !mounted ||
          ModalRoute.of(context)?.isCurrent != true) {
        return;
      }
    }
    if (!edit.apply()) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('输入内容已变化，已保留当前内容。')));
    }
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final chat = widget.chat;
    final turns = chat.turns;
    // Keep the initially loaded page in place. Older pages grow upward and an
    // expanding reply grows downward, without moving messages being read.
    var split = turns.indexWhere((turn) => turn.id == _anchorId);
    if (split < 0) {
      split = 0;
      _anchorId = turns[split].id;
    }
    Widget row(int i) => _TurnRow(
      key: ValueKey(turns[i].id),
      turn: turns[i],
      activeChat: i == turns.length - 1 ? chat : null,
      onReedit: chat.canSwitch ? _reedit : null,
    );
    final messages = NotificationListener<ScrollMetricsNotification>(
      onNotification: (event) {
        if (event.depth == 0) _scheduleFollow();
        return false;
      },
      child: NotificationListener<ScrollNotification>(
        onNotification: _onScroll,
        child: CustomScrollView(
          controller: _scroll,
          center: _center,
          slivers: [
            if (chat.hasEarlier || chat.loadingEarlier)
              SliverToBoxAdapter(
                child: Center(
                  child: TextButton(
                    onPressed: chat.loadingEarlier ? null : _loadEarlier,
                    child: Text(chat.loadingEarlier ? '正在读取…' : '查看更早消息'),
                  ),
                ),
              ),
            SliverList.builder(
              itemCount: split,
              itemBuilder: (_, i) => row(split - 1 - i),
            ),
            SliverList.builder(
              key: _center,
              itemCount: turns.length - split,
              itemBuilder: (_, i) => row(split + i),
            ),
          ],
        ),
      ),
    );
    return LayoutBuilder(
      builder: (context, viewport) => Stack(
        children: [
          Positioned.fill(child: messages),
          // Leave space to read above the button, including at large text sizes.
          if (!_following && viewport.maxHeight >= 104)
            Positioned(
              right: 12,
              bottom: 8,
              child: FilledButton.tonalIcon(
                onPressed: _returnToLatest,
                icon: const Icon(Icons.arrow_downward, size: 18),
                label: const Text('回到最新'),
              ),
            ),
        ],
      ),
    );
  }
}

class _TurnRow extends StatelessWidget {
  const _TurnRow({
    super.key,
    required this.turn,
    required this.activeChat,
    required this.onReedit,
  });

  final ChatTurn turn;
  final ChatController? activeChat;
  final ValueChanged<ChatTurn>? onReedit;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final chat = activeChat;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (turn.archived?.isAssistant != true)
            Align(
              alignment: Alignment.centerRight,
              child: FractionallySizedBox(
                widthFactor: 0.90,
                child: Align(
                  alignment: Alignment.centerRight,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: colors.primaryContainer,
                      borderRadius: BorderRadius.circular(18),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 14,
                        vertical: 9,
                      ),
                      child: SelectableText(
                        turn.question,
                        semanticsLabel: '你：${turn.question}',
                        style: theme.textTheme.bodyLarge?.copyWith(
                          color: colors.onPrimaryContainer,
                          height: 1.45,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          const SizedBox(height: 14),
          if (turn.archived?.isAssistant == false)
            Text('导入的历史消息', style: theme.textTheme.labelSmall)
          else if (chat == null)
            _Answer(turn: turn, onReedit: onReedit)
          else
            ValueListenableBuilder<ChatTurn?>(
              valueListenable: chat.latestTurn,
              builder: (_, latest, _) => _Answer(
                turn: latest != null && latest.id == turn.id ? latest : turn,
                onReedit: onReedit,
              ),
            ),
          for (final c
              in turn.archived?.citations ?? const <ArchivedCitation>[])
            ExpansionTile(
              title: Text('历史引用：${c.title}'),
              childrenPadding: const EdgeInsets.symmetric(
                horizontal: 16,
                vertical: 8,
              ),
              children: [
                SelectableText(c.excerpt ?? '没有保存摘录。'),
                const Text('仅有备份记录，不能打开原文。'),
              ],
            ),
          if (turn.sources case final sources?)
            for (final source in sources) ChatSourceLink(source: source),
        ],
      ),
    );
  }
}

class _Answer extends StatelessWidget {
  const _Answer({required this.turn, required this.onReedit});

  final ChatTurn turn;
  final ValueChanged<ChatTurn>? onReedit;

  void _showDispatch(BuildContext context) {
    final receipt = gatewayRouteReceipt(
      conversationId: turn.conversationId,
      turnId: turn.id,
    );
    showDialog<void>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('发送记录'),
        scrollable: true,
        content: FutureBuilder<GatewayRouteReceipt?>(
          future: receipt,
          builder: (context, snapshot) {
            if (snapshot.connectionState != ConnectionState.done) {
              return const Text('正在读取发送记录…');
            }
            if (snapshot.hasError) return const Text('未能读取记录，请关闭后重试。');
            final record = snapshot.data;
            if (record == null) return const Text('此回复没有保存发送记录。');
            final standby = record.standbyAttempt;
            return SelectableText(
              [
                if (record.routeName case final name?) '方案：$name',
                '首选尝试：${record.primary.modelId}\n${record.primary.baseUrl}',
                if (standby != null)
                  '备用尝试：${standby.modelId}\n${standby.baseUrl}',
              ].join('\n\n'),
            );
          },
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('关闭'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final status = switch (turn.phase) {
      ChatPhase.running => '正在生成',
      ChatPhase.completed => '已完成',
      ChatPhase.stopped => '已停止',
      ChatPhase.interrupted => '已中断',
    };
    final style = theme.textTheme.bodyLarge?.copyWith(height: 1.55);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        DefaultTextStyle(
          style: theme.textTheme.labelMedium!.copyWith(
            color: colors.onSurfaceVariant,
          ),
          child: Wrap(
            spacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                turn.archived != null
                    ? '历史回复${turn.modelId == null ? '' : ' · ${turn.modelId}'}'
                    : turn.modelId ?? '本地演示',
              ),
              Semantics(container: true, liveRegion: true, child: Text(status)),
              if (turn.archived == null &&
                  turn.modelId != null &&
                  turn.phase != ChatPhase.running)
                IconButton(
                  tooltip: '查看发送记录',
                  onPressed: () => _showDispatch(context),
                  icon: const Icon(Icons.receipt_long_outlined, size: 18),
                ),
            ],
          ),
        ),
        if (turn.answer.isNotEmpty) ...[
          const SizedBox(height: 4),
          if (turn.phase == ChatPhase.running)
            Text(turn.answer, style: style)
          else
            ReplyContent(text: turn.answer, style: style),
        ],
        if (turn.phase == ChatPhase.interrupted)
          Text(
            turn.archived != null
                ? '这是导入时的状态，未重新发送。'
                : turn.issue == null
                ? '回复已中断，保留已保存的文字，不会自动重发。'
                : '${gatewayMessage(turn.issue!)} 不会自动重发。',
            style: theme.textTheme.bodySmall?.copyWith(
              color: colors.onSurfaceVariant,
            ),
          ),
        if (turn.archived == null &&
            (turn.phase == ChatPhase.interrupted ||
                turn.phase == ChatPhase.stopped) &&
            turn.question.trim().isNotEmpty)
          TextButton.icon(
            onPressed: onReedit == null ? null : () => onReedit!(turn),
            icon: const Icon(Icons.edit_outlined, size: 18),
            label: const Text('重新编辑问题'),
          ),
      ],
    );
  }
}
