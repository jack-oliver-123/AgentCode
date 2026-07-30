import { Box, Text } from 'ink';
import React, { useEffect, useState, type ReactElement } from 'react';

import type { ChatMessage, ChatSessionActivity, ChatSessionDraft } from '../../session/types.js';

const MAX_VISIBLE_MESSAGES = 8;
const MAX_VISIBLE_MESSAGES_WITH_DRAFT = 5;
const MAX_VISIBLE_TEXT_LENGTH = 1200;
const ACTIVITY_FRAME_INTERVAL_MS = 120;
const WAITING_FOR_FIRST_TOKEN_TEXT = 'Waiting for the first token…';
const ACTIVITY_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'] as const;

export interface TranscriptPaneProps {
  messages: ChatMessage[];
  draft?: ChatSessionDraft | undefined;
  activities?: readonly ChatSessionActivity[] | undefined;
  showThinking: boolean;
}

interface TranscriptMessageProps {
  message: ChatMessage;
  currentTurn: boolean;
}

interface DraftMessageProps {
  draft: ChatSessionDraft;
  showThinking: boolean;
}

export function TranscriptPane({ messages, draft, activities = [], showThinking }: TranscriptPaneProps): ReactElement {
  const visibleMessageLimit = draft === undefined ? MAX_VISIBLE_MESSAGES : MAX_VISIBLE_MESSAGES_WITH_DRAFT;
  const hiddenMessageCount = Math.max(0, messages.length - visibleMessageLimit);
  const visibleMessages = messages.slice(-visibleMessageLimit);
  const latestUserIndex = findLatestUserIndex(visibleMessages);
  const currentTurnStart = latestUserIndex >= 0 ? latestUserIndex : Math.max(0, visibleMessages.length - 1);
  const historyMessages = visibleMessages.slice(0, currentTurnStart);
  const currentMessages = visibleMessages.slice(currentTurnStart);
  const hasConversation = messages.length > 0 || draft !== undefined || activities.length > 0;

  return (
    <Box
      flexDirection="column"
      marginY={1}
      minHeight={0}
      flexShrink={1}
      overflowY="hidden"
      justifyContent="flex-end"
    >
      {!hasConversation ? (
        <Box flexDirection="column" flexShrink={0}>
          <Text color="cyan">Ready for a new AgentCode conversation.</Text>
          <Text color="gray">Ask a question about your project or describe what you want to explore.</Text>
        </Box>
      ) : null}
      {hiddenMessageCount > 0 || historyMessages.length > 0 ? (
        <Box
          flexDirection="column"
          minHeight={0}
          flexShrink={2}
          overflowY="hidden"
          justifyContent="flex-end"
        >
          {hiddenMessageCount > 0 ? (
            <Box flexShrink={0}>
              <Text color="gray">… {hiddenMessageCount} earlier messages hidden; latest context is shown below</Text>
            </Box>
          ) : null}
          {historyMessages.map((message) => (
            <TranscriptMessage key={message.id} message={message} currentTurn={false} />
          ))}
        </Box>
      ) : null}
      {hasConversation ? (
        <Box flexDirection="column" minHeight={4} flexShrink={1} overflowY="hidden" justifyContent="flex-end">
          {currentMessages.map((message) => (
            <TranscriptMessage key={message.id} message={message} currentTurn />
          ))}
          {activities.length > 0 ? (
            <Box flexDirection="column" minHeight={0} flexShrink={1} overflowY="hidden" justifyContent="flex-end">
              {activities.slice(-4).map((activity) => (
                <Box key={activity.id} flexShrink={0}>
                  <Text color={activity.type === 'steer' ? 'cyan' : 'yellow'}>{formatActivity(activity)}</Text>
                </Box>
              ))}
            </Box>
          ) : null}
          {draft !== undefined ? <DraftMessage draft={draft} showThinking={showThinking} /> : null}
        </Box>
      ) : null}
    </Box>
  );
}

function findLatestUserIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user') return index;
  }
  return -1;
}

function formatActivity(activity: ChatSessionActivity): string {
  switch (activity.type) {
    case 'steer':
      return `↪ Steer: ${activity.text}`;
    case 'stopped':
      return '■ Run stopped';
    case 'review':
      return `◆ Review: ${activity.findingCount} finding(s) · ${activity.summary}`;
    case 'skill':
      switch (activity.event) {
        case 'skill.activated':
          return `Skill activated: ${activity.name}`;
        case 'skill.updated':
          return `Skill updated: ${activity.name}`;
        case 'skill.deactivated':
          return `Skill deactivated: ${activity.name}`;
        case 'skill.invalidated':
          return `Skill unavailable after reload: ${activity.name}`;
        case 'skill.run.started':
          return `Skill run started: ${activity.name}`;
        case 'skill.run.interrupted':
          return `Skill run interrupted: ${activity.name}`;
        case 'skill.run.completed':
          return `Skill result: ${activity.name} completed`;
        case 'skill.run.failed':
          return `Skill run failed: ${activity.name}`;
        case 'skill.run.stopped':
          return `Skill run stopped: ${activity.name}`;
      }
  }
}

function TranscriptMessage({ message, currentTurn }: TranscriptMessageProps): ReactElement {
  const textParts = message.parts.filter((part) => part.type === 'text');
  const toolUseParts = message.parts.filter((part) => part.type === 'tool_use');
  const text = truncateText(textParts.map((part) => part.text).join(''));

  if (message.role === 'user') {
    return (
      <Box
        flexDirection="column"
        marginBottom={1}
        minHeight={0}
        flexShrink={0}
        overflowY="hidden"
        justifyContent="flex-end"
      >
        <Box flexShrink={0}>
          <Box flexShrink={0} width={2}>
            <Text color="blue">▌</Text>
          </Box>
          <Box flexDirection="column" flexShrink={1}>
            <Text color="cyan" wrap="wrap">
              {text}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      marginBottom={1}
      minHeight={currentTurn ? 1 : 0}
      flexShrink={currentTurn ? 1 : 0}
      overflowY="hidden"
      justifyContent="flex-end"
    >
      <Box flexDirection="column" paddingLeft={2} flexShrink={0}>
        {toolUseParts.map((part, index) => (
          <Text key={index} color={part.isError ? 'yellow' : 'gray'} wrap="wrap">
            ┄ {part.summary}
          </Text>
        ))}
        {text.length > 0 ? <Text wrap="wrap">{text}</Text> : null}
      </Box>
    </Box>
  );
}

function DraftMessage({ draft, showThinking }: DraftMessageProps): ReactElement {
  const frame = useActivityFrame();
  const visibleText = formatDraftVisibleText(draft.visibleText);
  const statusText = formatDraftStatus(draft, showThinking);

  return (
    <Box
      flexDirection="column"
      marginBottom={1}
      minHeight={2}
      flexShrink={1}
      overflowY="hidden"
      justifyContent="flex-end"
    >
      <Box flexDirection="column" paddingLeft={2} flexShrink={0}>
        <Text color="blue">
          {frame} {statusText}
        </Text>
        {draft.activity.type === 'tool' ? null : <Text wrap="wrap">{visibleText}</Text>}
        {showThinking && draft.thinkingText.length > 0 ? (
          <Text color="gray" wrap="wrap">
            Thinking: {truncateText(draft.thinkingText, 'tail')}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

function useActivityFrame(): string {
  const [frameIndex, setFrameIndex] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrameIndex((currentIndex) => (currentIndex + 1) % ACTIVITY_FRAMES.length);
    }, ACTIVITY_FRAME_INTERVAL_MS);

    return () => clearInterval(timer);
  }, []);

  return ACTIVITY_FRAMES[frameIndex] ?? ACTIVITY_FRAMES[0];
}

function formatDraftVisibleText(visibleText: string): string {
  if (visibleText.length === 0) {
    return WAITING_FOR_FIRST_TOKEN_TEXT;
  }

  return truncateText(visibleText, 'tail');
}

function formatDraftStatus(draft: ChatSessionDraft, showThinking: boolean): string {
  if (draft.activity.type === 'tool') {
    return `Using ${draft.activity.toolName}`;
  }
  if (draft.activity.type === 'retry') {
    return `Retrying ${draft.activity.attempt}/${draft.activity.maxRetries} · ${draft.activity.delayMs}ms`;
  }

  const hasVisibleText = draft.visibleText.length > 0;

  if (!hasVisibleText) {
    return showThinking ? 'Thinking' : 'Waiting for model response';
  }

  return `Writing · ${draft.visibleText.length} chars`;
}

function truncateText(text: string, keep: 'head' | 'tail' = 'head'): string {
  if (text.length <= MAX_VISIBLE_TEXT_LENGTH) {
    return text;
  }

  if (keep === 'tail') {
    return `…${text.slice(-MAX_VISIBLE_TEXT_LENGTH)}`;
  }

  return `${text.slice(0, MAX_VISIBLE_TEXT_LENGTH)}…`;
}
