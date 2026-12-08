// The app shell's "send an unfinished member to /welcome" check (164
// SPEED-007). It asked GET /api/auth/onboarding on every navigation. A
// finished onboarding stays finished, so once the server says
// `completed === true` for an account (session user + workspace), this gate
// stops asking for that account. Anything else (incomplete, an error, an odd
// answer) is not remembered, and an answer that arrives after the account
// changed is ignored. Switching account, or signing out, forgets everything.
export class OnboardingGate {
  private account: string | null = null;
  private completedFor: string | null = null;
  // Bumped on every account change, so an answer to a question asked before
  // any switch (even A -> B -> A) is ignored.
  private generation = 0;

  /** The signed-in account changed (or signed out): forget what was learned. */
  setAccount(key: string | null): void {
    if (key === this.account) return;
    this.account = key;
    this.completedFor = null;
    this.generation += 1;
  }

  /** Resolves true only when this account's onboarding is reported incomplete. */
  async needsWelcome(key: string, fetchState: () => Promise<Response>): Promise<boolean> {
    this.setAccount(key);
    if (this.completedFor === key) return false;
    const generation = this.generation;
    let state: { completed?: unknown } | null;
    try {
      const response = await fetchState();
      if (!response.ok) return false;
      state = await response.json();
    } catch {
      return false;
    }
    if (this.generation !== generation) return false;
    if (state?.completed === true) {
      this.completedFor = key;
      return false;
    }
    return state?.completed === false;
  }
}
