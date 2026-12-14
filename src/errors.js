// Shared by index.js (the tablet page) and email.js (the email bot).
// Every failure that we know how to explain carries a short code, so each place can word it its own way.
//   Claude:  claude-credit  claude-key  claude-model  claude-rate  claude-busy  claude-timeout
//            claude-shape   claude-network  claude-other
//   Google:  g-secret  g-key  g-calendar  g-perm  g-other
export class AppError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

// What the tablet page shows (one plain sentence each). The email bot has its own wording per code.
export function claudeProblem(status, apiMessage) {
  const m = apiMessage || '';
  if (status === 401 || status === 403) return new AppError('claude-key', 'Claude rejected the API key. Check the ANTHROPIC_API_KEY secret.', { status });
  if (status === 400 && /credit balance/i.test(m)) return new AppError('claude-credit', 'The Claude account is out of credit. Add credit in the Claude Console.', { status });
  if (status === 404) return new AppError('claude-model', 'Claude model not found. Check the CLAUDE_MODEL setting.', { status });
  if (status === 429) return new AppError('claude-rate', 'Claude is rate limiting (or the spend limit is reached). Try again in a minute.', { status });
  if (status >= 500) return new AppError('claude-busy', 'Claude is busy right now. Try again.', { status });
  return new AppError('claude-other', 'Claude said ' + status + (m ? ': ' + m : ''), { status });
}

export function googleProblem(status, hint) {
  if (status === 403) return new AppError('g-perm', 'Google says the robot may not change this calendar. In Campden sharing, set the robot to "Make changes to events"', { status });
  if (status === 404) return new AppError('g-calendar', 'Calendar not found: check CALENDAR_ID' + (hint || ''), { status });
  return new AppError('g-other', 'Google Calendar said ' + status + (hint || ''), { status });
}
