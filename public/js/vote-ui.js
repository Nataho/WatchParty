import { escapeHtml, formatTime, icon } from './ui.js';

const CHOICE_LABELS = {
  yes: 'Yes',
  no: 'No',
  skip: 'Skip (no vote)',
};

export class VoteDialog {
  constructor({ onVote, now }) {
    this.onVote = onVote;
    this.now = now || (() => Date.now());
    this.vote = null;
    this.selfId = null;
    this.dialog = null;
    this.ticker = null;
  }

  open(vote, selfId) {
    if (!this.dialog) this.build();
    this.vote = vote;
    this.selfId = selfId;
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    this.startTicker();
  }

  update(vote, selfId) {
    this.vote = vote;
    this.selfId = selfId;
    this.render();
    if (!this.dialog) {
      this.open(vote, selfId);
      return;
    }
    if (!this.dialog.open) this.dialog.showModal();
    this.startTicker();
  }

  build() {
    const dialog = document.createElement('dialog');
    dialog.className = 'vote-dialog';
    dialog.innerHTML = `
      <div class="dialog-body vote-body">
        <p class="eyebrow">SKIP VOTE</p>
        <h2 class="vote-title">Skip?</h2>
        <p class="vote-text"></p>

        <div class="vote-tally">
          <div class="vote-tally-item"><strong data-tally="yes">0</strong><span>Yes</span></div>
          <div class="vote-tally-item"><strong data-tally="no">0</strong><span>No</span></div>
          <div class="vote-tally-item"><strong data-tally="skip">0</strong><span>Skip</span></div>
        </div>

        <div class="vote-actions">
          <button class="btn btn-primary" type="button" data-choice="yes">${icon('check')} Yes</button>
          <button class="btn btn-ghost" type="button" data-choice="no">${icon('x')} No</button>
          <button class="btn btn-ghost" type="button" data-choice="skip">Skip (no vote)</button>
        </div>

        <p class="vote-count"></p>
        <p class="vote-note" hidden></p>
      </div>`;

    document.body.appendChild(dialog);
    this.dialog = dialog;
    this.title = dialog.querySelector('.vote-title');
    this.text = dialog.querySelector('.vote-text');
    this.count = dialog.querySelector('.vote-count');
    this.note = dialog.querySelector('.vote-note');
    this.tally = {
      yes: dialog.querySelector('[data-tally="yes"]'),
      no: dialog.querySelector('[data-tally="no"]'),
      skip: dialog.querySelector('[data-tally="skip"]'),
    };
    this.buttons = Array.from(dialog.querySelectorAll('[data-choice]'));

    for (const button of this.buttons) {
      button.addEventListener('click', () => {
        if (!this.vote || !this.eligible || this.vote.votes?.[this.selfId]) return;
        this.setDisabled(true);
        this.note.hidden = false;
        this.note.textContent = 'Sending your vote…';
        this.onVote?.(button.dataset.choice);
      });
    }

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
    });
  }

  render() {
    if (!this.dialog || !this.vote) return;
    const vote = this.vote;
    this.eligible = Boolean(vote.eligibleIds?.includes(this.selfId));
    const myVote = vote.votes?.[this.selfId] || null;

    this.title.textContent = `Skip to ${formatTime(vote.target)}?`;
    this.text.innerHTML = `<strong>${escapeHtml(vote.initiatorName || 'Someone')}</strong> wants to jump to ${escapeHtml(
      formatTime(vote.target),
    )}. Yes must beat No; Skip is an abstention.`;

    this.tally.yes.textContent = String(vote.tally?.yes || 0);
    this.tally.no.textContent = String(vote.tally?.no || 0);
    this.tally.skip.textContent = String(vote.tally?.skip || 0);

    this.setDisabled(!this.eligible || Boolean(myVote));

    if (!this.eligible) {
      this.note.hidden = false;
      this.note.textContent = 'You joined after this vote started. You can watch the result.';
    } else if (myVote) {
      this.note.hidden = false;
      this.note.textContent = `You voted ${CHOICE_LABELS[myVote] || myVote}. Waiting for the rest of the room…`;
    } else {
      this.note.hidden = true;
    }

    this.updateCountdown();
  }

  updateCountdown() {
    if (!this.vote || !this.count) return;
    const remaining = Math.max(0, Math.ceil((this.vote.endsAt - this.now()) / 1000));
    this.count.textContent = `${remaining}s left · ${this.vote.votedCount} of ${this.vote.eligibleCount} voted`;
  }

  setDisabled(disabled) {
    for (const button of this.buttons || []) button.disabled = disabled;
  }

  startTicker() {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.updateCountdown(), 500);
  }

  close() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
    if (this.dialog?.open) this.dialog.close();
    this.dialog?.remove();
    this.dialog = null;
    this.vote = null;
    this.selfId = null;
  }
}
