// Preload for the boot tests: the bot never reaches Discord.
// LOGIN_MODE=hang keeps login pending; reject fails it the way discord.js does for a bad token; network fails it the
// way a DNS or connection error does; ready-mismatch reports ready for a different application, so preflight fails.
import { Client, Events } from 'discord.js';

Client.prototype.login = function login() {
  const mode = process.env.LOGIN_MODE;
  if (mode === 'reject') {
    const error = Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' });
    error.name = 'DiscordjsError [TokenInvalid]';
    return Promise.reject(error);
  }
  if (mode === 'network') {
    return Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' }));
  }
  if (mode === 'ready-mismatch') {
    this.application = { id: '999999999999999999' };
    setTimeout(() => this.emit(Events.ClientReady, this), 50);
  }
  return new Promise(() => {});
};
