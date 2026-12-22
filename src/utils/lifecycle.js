/** Process lifecycle state shared by the server, readiness checks and middleware. */
let shuttingDown = false;

export const isShuttingDown = () => shuttingDown;

export const markShuttingDown = () => {
  shuttingDown = true;
};
