import {
  miniActionSchema,
  miniAiKindSchema,
  miniNewFeedbackActionSchema,
  type MiniAction,
} from '@lingoweave/contracts';

export function miniAiTools(kind: ReturnType<typeof miniAiKindSchema.parse>, audioEnabled = false) {
  if (kind === 'prepare') return ['learning_commit'];
  if (kind === 'dialogue') return ['learning_get_context'];
  const names = [
    'learning_get_context',
    'learning_get_history',
    'learning_get_word',
    'learning_commit',
  ];
  return kind === 'advisor' && audioEnabled
    ? [...names, 'learning_get_audio', 'learning_generate_audio']
    : names;
}

export const miniAiActions: Record<
  ReturnType<typeof miniAiKindSchema.parse>,
  MiniAction['type'][]
> = {
  dialogue: [],
  prepare: ['add_sentences'],
  writing: ['publish_writing', 'create_focus', 'update_focus'],
  feedback: ['qualitative_feedback', 'create_focus', 'update_focus'],
  advisor: [
    'set_long_term_plan',
    'set_today_plan',
    'clear_today_plan',
    'set_session_plan',
    'clear_session_plan',
    'create_focus',
    'update_focus',
    'remember_preference',
    'forget_preference',
  ],
};

export function miniAiActionOptions(kind: ReturnType<typeof miniAiKindSchema.parse>) {
  return miniActionSchema.options
    .filter((option) => miniAiActions[kind].includes(option.shape.type.value))
    .map((option) =>
      option.shape.type.value === 'qualitative_feedback' ? miniNewFeedbackActionSchema : option,
    );
}
