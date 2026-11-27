// npm run reset-kill: clear the kill flag so the agent can be started again.
// The agent never auto-restarts after a kill; the operator clears it explicitly.
const { clearKill } = require('./kill');

if (clearKill()) {
  console.log('Kill flag cleared. You can start the agent again with: npm start');
} else {
  console.log('No kill flag was set.');
}
