import { PermissionFlagsBits, SlashCommandBuilder, type ApplicationCommandData, type Guild } from 'discord.js';
import { MAX_HALL_PROMPT } from './hall.js';

export const commands = [
  new SlashCommandBuilder().setName('about').setDescription('About dvc.services and dvc.labs.'),
  new SlashCommandBuilder().setName('verification')
    .setDescription('Refresh the verification panel.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('member')
    .setDescription('Inspect a server member’s profile, roles, permissions, and current status.')
    .addUserOption(option => option.setName('user').setDescription('The server member to look up.').setRequired(true)),
  new SlashCommandBuilder().setName('ask').setDescription('Ask hallAI a question. Use reset without a question to clear context.')
    .addStringOption(option => option.setName('prompt').setDescription('Your question (sent to Hall and OpenAI; avoid sensitive information).')
      .setMinLength(1).setMaxLength(MAX_HALL_PROMPT))
    .addBooleanOption(option => option.setName('private').setDescription('Use your private conversation (default: public).'))
    .addBooleanOption(option => option.setName('reset').setDescription('Clear this conversation’s context, with or without a new question.')),
  new SlashCommandBuilder().setName('cherrycreek').setDescription('Request access to the Cherry Creek Java server.'),
];

// Returns the names of commands that were added, changed, or removed; empty when Discord already had them all.
export async function syncCommands(guild: Guild): Promise<string[]> {
  const desired = commands.map(command => command.toJSON());
  const unmatched = (await guild.commands.fetch()).clone();
  const changed = new Set<string>();
  for (const definition of desired) {
    // discord.js compares received camelCase options with API snake_case definitions,
    // including nested options, defaults, and localisations. Keep option order meaningful.
    // Builder JSON is supported at runtime; its types also allow explicit undefined fields.
    // Discord may fill contexts and integration types with its own defaults; only compare them when we set them.
    const key = unmatched.findKey(command => command.equals({
      ...definition, nsfw: definition.nsfw ?? false,
      contexts: definition.contexts ?? command.contexts,
      integration_types: definition.integration_types ?? command.integrationTypes,
    } as ApplicationCommandData, true));
    if (key === undefined) changed.add(definition.name);
    else unmatched.delete(key);
  }
  for (const command of unmatched.values()) changed.add(command.name);
  if (changed.size) await guild.commands.set(desired);
  return [...changed];
}
