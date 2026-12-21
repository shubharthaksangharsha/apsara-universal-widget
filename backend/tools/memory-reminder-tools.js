/**
 * Persistent Memory & Scheduled Reminder Tools
 * - save_memory, recall_memory, forget_memory
 * - create_reminder, list_reminders, delete_reminder
 */

function getMemoryReminderToolDeclarations(Behavior) {
  return [
    {
      name: 'save_memory',
      description: 'Save a persistent fact, user preference, or feedback across sessions.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Short snake_case memory key' },
          content: { type: 'STRING', description: 'Concise 1-2 sentence fact to remember' },
          type: { type: 'STRING', enum: ['user', 'feedback', 'preference', 'context', 'reference'] },
          pinned: { type: 'BOOLEAN' },
        },
        required: ['name', 'content'],
      },
    },
    {
      name: 'recall_memory',
      description: 'Search persistent memories by query, or list all memories if query is omitted.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING' },
        },
      },
    },
    {
      name: 'forget_memory',
      description: 'Delete a saved memory by name.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
        },
        required: ['name'],
      },
    },
    {
      name: 'create_reminder',
      description: 'Create a scheduled reminder or recurring action (fires desktop notification & voice notice).',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          instructions: { type: 'STRING' },
          recurrence: { type: 'STRING', enum: ['ONCE', 'DAILY', 'WEEKLY', 'MONTHLY'] },
          trigger_in_minutes: { type: 'INTEGER' },
          trigger_at_iso: { type: 'STRING' },
          hour: { type: 'INTEGER' },
          minute: { type: 'INTEGER' },
        },
        required: ['name'],
      },
    },
    {
      name: 'list_reminders',
      description: 'List active scheduled reminders.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          include_disabled: { type: 'BOOLEAN' },
        },
      },
    },
    {
      name: 'delete_reminder',
      description: 'Delete a scheduled reminder by id or name.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          name: { type: 'STRING' },
        },
      },
    },
  ];
}

module.exports = {
  getMemoryReminderToolDeclarations,
};
