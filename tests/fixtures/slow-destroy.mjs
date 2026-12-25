// Preload for the boot tests: client.destroy() takes a moment, so a second signal can arrive mid-shutdown.
import { Client } from 'discord.js';

const destroy = Client.prototype.destroy;
Client.prototype.destroy = async function slowDestroy() {
  await new Promise(resolve => setTimeout(resolve, 300));
  return destroy.call(this);
};
