import React from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { domAnimation, LazyMotion, m, useReducedMotion } from 'framer-motion';
import { bracketApi, errorMessage, errorStatus } from '../services/api';
import type { Bracket, Item, ItemRanking } from '@/types';
import MediaPreview from '../components/MediaPreview';
import { PageLoader, TypeIcon, formatDate, typeLabel } from '../components/BracketCard';
import ShareButton from '../components/ShareButton';
import ReportButton from '../components/ReportButton';
import HiddenNotice from '../components/HiddenNotice';
import PageMeta, { bracketKind, pageTitle } from '../components/PageMeta';
import { useAuth } from '../contexts/AuthContext';
import { useSessionBattles } from '../contexts/SessionBattleContext';
import {
  bracketSizeOptions, champion as championOf, currentMatch, defaultBracketSize, layoutTournament, pick, playedMatches,
  progress, realMatchCount, roundName, TournamentState,
} from '@/utils/tournament';
import { displayScore, scoreRun } from '@/utils/rankings';
import { playSelectionTick, playSuccessChime, playTick } from '@/utils/sound';
import { useLatest } from '@/utils/useLatest';
import { clearSavedRun, loadSavedRun, picksOf, restoreTournament, saveRun, type SavedRun } from '@/utils/runProgress';

type Load =
  | { status: 'loading' }
  | { status: 'error'; title: string; message: string; notFound?: boolean }
  | { status: 'ready'; bracket: Bracket; items: Item[] };

// The current leader loads on its own, so a failed ranking never blocks playing the bracket.
type Leader = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; value: ItemRanking | null };

/** A run the server started: its ticket and the entrants it picked. Its picks live in the tournament. */
type Run = Omit<SavedRun, 'picks'>;

interface Animation {
  winnerId: number;
  loserId: number;
}

// A full bracket is dozens of picks, so the reveal stays short enough not to feel like waiting.
const PICK_ANIMATION_MS = 1200;

const EASE_OUT = [0.23, 1, 0.32, 1] as const;

// Reduced motion: fades still play, movement jumps straight to its end state.
const useMoveTransition = (transition: object) => {
  const reduceMotion = useReducedMotion();
  return reduceMotion ? { ...transition, transform: { duration: 0 } } : transition;
};

const BracketPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const bracketId = Number(id);
  const navigate = useNavigate();
  const { currentUser } = useAuth();
  const { addSessionBattle } = useSessionBattles();

  const [load, setLoad] = React.useState<Load>({ status: 'loading' });
  const [reloadKey, setReloadKey] = React.useState(0);
  const [leader, setLeader] = React.useState<Leader>({ status: 'loading' });
  const [leaderReloadKey, setLeaderReloadKey] = React.useState(0);
  const [selectedSize, setSelectedSize] = React.useState<number | null>(null);
  const [tournament, setTournament] = React.useState<TournamentState | null>(null);
  // The server picks who plays and signs it; saving the run hands the ticket back. One ticket
  // per run, so retrying a save is idempotent.
  const [run, setRun] = React.useState<Run | null>(null);
  // A run left unfinished (or unsaved) in this tab, offered on the start screen.
  const [resumable, setResumable] = React.useState<{ run: SavedRun; tournament: TournamentState } | null>(null);
  const [starting, setStarting] = React.useState(false);
  const [startError, setStartError] = React.useState<string | null>(null);
  const [animation, setAnimation] = React.useState<Animation | null>(null);
  const pickTimer = React.useRef<ReturnType<typeof setTimeout>>(undefined);

  const [form, setForm] = React.useState({ displayName: '', comment: '' });
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const prevUid = React.useRef<string | null>(currentUser?.uid ?? null);

  React.useEffect(() => () => clearTimeout(pickTimer.current), []);

  // Signing out or switching accounts drops any hidden bracket, unfinished run, Google name and
  // unpublished comment from the screen; a guest signing in (prevUid === null) keeps theirs.
  React.useEffect(() => {
    const nextUid = currentUser?.uid ?? null;
    if (prevUid.current !== null && nextUid !== prevUid.current) {
      clearTimeout(pickTimer.current);
      setAnimation(null);
      setTournament(null);
      setRun(null);
      setResumable(null);
      setForm({ displayName: '', comment: '' });
      setSaveError(null);
      clearSavedRun(bracketId);
      setReloadKey(k => k + 1);
    }
    prevUid.current = nextUid;
  }, [currentUser?.uid, bracketId]);

  React.useEffect(() => {
    let cancelled = false;
    setLoad({ status: 'loading' });
    setTournament(null);
    setRun(null);
    setResumable(null);
    setStartError(null);
    setSelectedSize(null);
    if (!Number.isInteger(bracketId) || bracketId <= 0) {
      setLoad({ status: 'error', title: 'Bracket not found', message: 'The link looks wrong.', notFound: true });
      return;
    }
    Promise.all([bracketApi.getBracket(bracketId), bracketApi.getBracketItems(bracketId)])
      .then(([bracket, items]) => {
        if (cancelled) return;
        if (items.length < 2) {
          setLoad({ status: 'error', title: 'This bracket can’t start', message: 'It needs at least 2 entries.' });
        } else {
          setLoad({ status: 'ready', bracket, items });
          setSelectedSize(defaultBracketSize(items.length));
          const saved = loadSavedRun(bracketId);
          const restored = saved && restoreTournament(saved, items);
          if (saved && restored) setResumable({ run: saved, tournament: restored });
          else if (saved) clearSavedRun(bracketId);
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setLoad(errorStatus(error) === 404
          ? { status: 'error', title: 'Bracket not found', message: 'It may have been removed, or the link is wrong.', notFound: true }
          : { status: 'error', title: 'Couldn’t load this bracket', message: errorMessage(error) });
      });
    return () => { cancelled = true; };
  }, [bracketId, reloadKey]);

  React.useEffect(() => {
    let cancelled = false;
    setLeader({ status: 'loading' });
    if (!Number.isInteger(bracketId) || bracketId <= 0) return;
    bracketApi.getBracketRankings(bracketId).then(
      rankings => { if (!cancelled) setLeader({ status: 'ready', value: rankings[0] ?? null }); },
      error => { if (!cancelled) setLeader({ status: 'error', message: errorMessage(error) }); },
    );
    return () => { cancelled = true; };
  }, [bracketId, leaderReloadKey]);

  // Every pick is stored at once, so a reload or a discarded tab can pick up where it stopped.
  React.useEffect(() => {
    if (tournament && run) saveRun(bracketId, { ...run, picks: picksOf(tournament) });
  }, [bracketId, tournament, run]);

  const complete = tournament?.complete ?? false;
  const signedInName = currentUser?.displayName ?? '';
  const signedInNameRef = useLatest(signedInName);
  React.useEffect(() => {
    if (complete) {
      setForm({ displayName: signedInNameRef.current, comment: '' });
      setSaveError(null);
    }
  }, [complete, signedInNameRef]);
  // Signing in on the champion screen fills in an empty name and never touches the comment.
  React.useEffect(() => {
    if (signedInName) setForm(f => (f.displayName ? f : { ...f, displayName: signedInName }));
  }, [signedInName]);

  const path = `/bracket/${bracketId}`;

  if (load.status === 'loading') {
    return <><PageMeta title="Bracket | Duely" path={path} /><PageLoader label="Loading bracket" /></>;
  }

  if (load.status === 'error') {
    return (
      <div className="page flex min-h-[60vh] flex-col items-start justify-center py-16">
        <PageMeta title={pageTitle(load.title)} path={path} noindex={load.notFound} />
        <h1 className="font-display text-[2.75rem] font-black leading-none">{load.title}</h1>
        <p className="mt-3 max-w-lg text-lg text-themed-secondary">{load.message}</p>
        <div className="mt-8 flex flex-wrap gap-3">
          <button onClick={() => setReloadKey(k => k + 1)} className="btn btn-primary">Try again</button>
          <Link to="/browse" className="btn btn-secondary">Browse brackets</Link>
        </div>
      </div>
    );
  }

  const { bracket, items } = load;
  const meta = (
    <PageMeta
      title={pageTitle(bracket.name, ` — ${items.length}-entry ${bracketKind(bracket.type, bracket.category)} bracket`)}
      description={`Play ${bracket.name}, a ${items.length}-entry ${bracketKind(bracket.type, bracket.category)} bracket in ${bracket.category || 'General'}. `
        + (bracket.description || 'Pick a favourite of two each match until one is left standing.')}
      path={path}
    />
  );

  if (!tournament) {
    const options = bracketSizeOptions(items.length);
    const start = async () => {
      if (!selectedSize || starting) return;
      playTick(1000, 0.1, 0.08);
      setStarting(true);
      setStartError(null);
      try {
        const started = await bracketApi.startRun(bracketId, selectedSize);
        const byId = new Map(items.map(item => [item.id, item]));
        const entrants = started.entrantIds.map(entrantId => byId.get(entrantId));
        if (entrants.some(entrant => !entrant)) {
          setStartError('This bracket changed since the page loaded. Reload the page to play.');
          return;
        }
        // A new run replaces the one left unfinished.
        setResumable(null);
        setRun({ ticket: started.ticket, size: started.size, entrantIds: started.entrantIds, startedAt: Date.now() });
        setTournament(layoutTournament(entrants as Item[], started.size));
      } catch (error) {
        setStartError(errorMessage(error, 'The bracket couldn’t be started.'));
      } finally {
        setStarting(false);
      }
    };
    return (
      <div className="page max-w-3xl pb-24 pt-10 sm:pt-16">
        {meta}
        {bracket.hiddenAt && <HiddenNotice bracketId={bracketId} onShown={() => setReloadKey(k => k + 1)} />}
        {resumable && (
          <ResumeNotice
            tournament={resumable.tournament}
            onResume={() => {
              const { picks: _picks, ...rest } = resumable.run;
              setRun(rest);
              setTournament(resumable.tournament);
              setResumable(null);
            }}
            onDiscard={() => { clearSavedRun(bracketId); setResumable(null); }}
          />
        )}
        <p className="mb-3 inline-flex items-center gap-2 text-sm font-semibold text-themed-secondary">
          <TypeIcon type={bracket.type} />
          {items.length} entries in this bracket
        </p>
        <h1 className="font-display text-[3rem] font-black leading-[0.95] text-themed-primary sm:text-[4rem]">
          {bracket.name}
        </h1>
        {bracket.description && (
          <p className="mt-4 max-w-2xl whitespace-pre-line text-lg text-themed-secondary">{bracket.description}</p>
        )}

        <fieldset className="mt-10">
          <legend className="font-display text-2xl font-extrabold text-themed-primary">How many go in?</legend>
          <p className="mt-1 text-themed-secondary">
            Bigger brackets take longer and give every entry a fair shot.
            {options[0] > items.length && ' Spare spots become byes, so a few entries skip the first round.'}
          </p>
          <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Bracket size">
            {options.map(size => {
              const matches = realMatchCount(items.length, size);
              const byes = Math.max(0, size - items.length);
              return (
                <label key={size} className="choice cursor-pointer px-4 py-3">
                  <input
                    type="radio"
                    name="bracket-size"
                    value={size}
                    checked={selectedSize === size}
                    onChange={() => { setSelectedSize(size); playTick(800, 0.1, 0.06); }}
                    className="sr-only"
                  />
                  <span className="block font-display text-[1.6rem] font-extrabold leading-none text-themed-primary">
                    {roundName(size)}
                  </span>
                  <span className="mt-1.5 block text-sm font-medium text-themed-tertiary">
                    {matches} {matches === 1 ? 'match' : 'matches'}
                    {byes > 0 && `, ${byes} ${byes === 1 ? 'bye' : 'byes'}`}
                    {size < items.length && `, ${size} random entries`}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {/* On phones the start button sticks to the bottom of the screen, so it's never below the size grid. */}
        <div className="sticky bottom-0 z-20 -mx-4 mt-8 border-t border-themed-primary bg-themed-primary px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:static sm:mx-0 sm:px-0 sm:pb-0 sm:pt-8">
          {startError && (
            <div className="notice notice-error mb-3" role="alert">
              <p className="font-semibold text-themed-primary">The bracket didn’t start</p>
              <p className="mt-0.5">{startError}</p>
            </div>
          )}
          <button
            disabled={!selectedSize || starting}
            onClick={() => void start()}
            className="btn btn-primary btn-lg w-full sm:w-auto sm:min-w-[16rem]"
          >
            {starting
              ? <><span className="spinner" /> Starting…</>
              : !selectedSize
                ? 'Pick a size to start'
                : `${startError ? 'Try again: start' : 'Start'} the ${roundName(selectedSize).toLowerCase()}`}
          </button>
        </div>

        <section className="card mt-10 p-5 sm:p-6" aria-labelledby="leader-title">
          <h2 id="leader-title" className="text-sm font-semibold text-themed-tertiary">Leading everyone’s ranking</h2>
          {leader.status === 'loading' && <p className="mt-2 text-themed-tertiary">Loading the ranking…</p>}
          {leader.status === 'error' && (
            <div className="mt-2" role="alert">
              <p className="text-themed-secondary">The ranking couldn’t be loaded. {leader.message}</p>
              <button type="button" onClick={() => setLeaderReloadKey(k => k + 1)} className="btn btn-secondary mt-3">
                Try again
              </button>
            </div>
          )}
          {leader.status === 'ready' && (leader.value ? (
            <div className="mt-2 flex items-center gap-4">
              <div className="h-14 w-24 shrink-0 overflow-hidden rounded-md bg-themed-tertiary">
                <MediaPreview item={leader.value.item} size="thumbnail" className="h-full w-full" />
              </div>
              <div className="min-w-0">
                <p className="font-display text-[1.6rem] font-extrabold leading-[1.05] text-themed-primary line-clamp-2">
                  {leader.value.item.title}
                </p>
                <p className="mt-1 text-sm text-themed-secondary tabular">
                  Score {displayScore(leader.value.score)} · {leader.value.winPercentage}% of matches won
                </p>
              </div>
            </div>
          ) : (
            <p className="mt-2 text-themed-secondary">Nobody has finished this bracket yet. Yours will be the first run.</p>
          ))}
          <Link to={`/results/${bracketId}`} className="btn btn-secondary mt-5">
            See results so far
          </Link>
        </section>

        <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className="text-sm text-themed-tertiary">
            {typeLabel(bracket.type)} bracket in {bracket.category || 'General'}
            {formatDate(bracket.createdAt) && <>, created {formatDate(bracket.createdAt)}</>}
          </p>
          <ReportButton targetType="bracket" targetId={bracketId} label="Report this bracket" />
        </div>

        <section className="mt-12" aria-labelledby="entries-title">
          <h2 id="entries-title" className="font-display text-2xl font-extrabold text-themed-primary">
            The {items.length} entries
          </h2>
          <ol className="mt-4 grid grid-cols-1 gap-x-6 sm:grid-cols-2">
            {items.map(item => (
              <li key={item.id} className="flex items-center gap-3 border-b border-themed-primary py-2.5">
                <div className="h-12 w-20 shrink-0 overflow-hidden rounded-md bg-themed-tertiary">
                  <MediaPreview item={item} size="thumbnail" className="h-full w-full" />
                </div>
                <span className="min-w-0 font-semibold leading-snug text-themed-primary line-clamp-2">{item.title}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    );
  }

  if (tournament.complete) {
    const champion = championOf(tournament);
    const matches = playedMatches(tournament);

    const save = async (withDetails: boolean) => {
      if (!run || saving) return;
      setSaving(true);
      setSaveError(null);
      const details = {
        displayName: withDetails ? form.displayName.trim() || undefined : undefined,
        comment: withDetails ? form.comment.trim() || undefined : undefined,
      };
      try {
        const saved = await bracketApi.saveBracketResult(bracketId, { ticket: run.ticket, matches, ...details });
        clearSavedRun(bracketId);
        if (!currentUser) {
          addSessionBattle({ bracketId, bracketName: bracket.name, ranking: saved.ranking, matches, ...details });
        }
        void navigate(`/results/${bracketId}?fromBattle=true`);
      } catch (error) {
        setSaveError(errorMessage(error, 'Your result couldn’t be saved.'));
        setSaving(false);
      }
    };

    const continueWithoutSaving = () => {
      clearSavedRun(bracketId);
      if (!currentUser) {
        // The same ranking the server would have derived from these matches.
        addSessionBattle({ bracketId, bracketName: bracket.name, ranking: scoreRun(matches).ranking, matches });
        void navigate(`/results/${bracketId}?fromBattle=true`);
      } else {
        void navigate(`/results/${bracketId}`);
      }
    };

    return (
      <div className="page max-w-2xl pb-24 pt-10 sm:pt-16">
        {meta}
        <ChampionReveal>
          <div
            className="relative overflow-hidden rounded-lg px-6 py-8 sm:px-8"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-primary-text)' }}
          >
            <svg className="absolute -bottom-6 -right-6 h-36 w-36 opacity-10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M6 1h12v4h4v2a5 5 0 01-5 5h-.4A6 6 0 0113 15.9V19h4v3H7v-3h4v-3.1A6 6 0 017.4 12H7a5 5 0 01-5-5V5h4V1zm0 6H4a3 3 0 002.3 2.9A6 6 0 016 8V7zm12 0v1a6 6 0 01-.3 1.9A3 3 0 0020 7h-2z" />
            </svg>
            <p className="relative font-semibold" style={{ color: 'inherit' }}>Your champion of {bracket.name}</p>
            <h1 className="relative mt-2 pr-10 font-display text-[2.5rem] font-black leading-[0.95] sm:text-[3.25rem]" style={{ color: 'inherit' }}>
              {champion ? champion.title : 'Bracket complete'}
            </h1>
          </div>

          <div className="mt-4">
            <ShareButton
              path={path}
              title={bracket.name}
              text={champion ? `My champion of ${bracket.name}: ${champion.title}. Who’s yours?` : `Play ${bracket.name} on Duely`}
              label="Share my champion"
            />
          </div>

          <form
            className="mt-8 space-y-5"
            onSubmit={(e) => { e.preventDefault(); void save(true); }}
          >
            <p className="text-themed-secondary">
              Add your name and a few words to the results page, or skip straight to the rankings.
            </p>
            <div>
              <label htmlFor="displayName" className="field-label">Your name</label>
              <input
                id="displayName"
                type="text"
                maxLength={100}
                value={form.displayName}
                onChange={(e) => setForm(f => ({ ...f, displayName: e.target.value }))}
                placeholder="Shown next to your comment"
                className="field"
                disabled={saving}
              />
            </div>
            <div>
              <div className="flex items-baseline justify-between">
                <label htmlFor="comment" className="field-label">
                  Comment <span className="font-normal text-themed-tertiary">(optional)</span>
                </label>
                <span className="field-hint tabular">{form.comment.length}/500</span>
              </div>
              <textarea
                id="comment"
                maxLength={500}
                rows={3}
                value={form.comment}
                onChange={(e) => setForm(f => ({ ...f, comment: e.target.value }))}
                placeholder="Why did this one win?"
                className="field resize-none"
                disabled={saving}
              />
            </div>

            {saveError && (
              <div className="notice notice-error" role="alert">
                <p className="font-semibold text-themed-primary">Your result wasn’t saved</p>
                <p className="mt-0.5">{saveError}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="submit" className="btn btn-primary">Try again</button>
                  <button type="button" onClick={continueWithoutSaving} className="btn btn-secondary">
                    Continue without saving
                  </button>
                </div>
                {!currentUser && (
                  <p className="mt-2 text-[0.8125rem]">Without saving, the run stays only in this tab.</p>
                )}
              </div>
            )}

            {!saveError && (
              <div className="flex flex-col gap-3 pt-2 sm:flex-row">
                <button type="submit" className="btn btn-primary btn-lg flex-1" disabled={saving}>
                  {saving ? <><span className="spinner" /> Saving…</> : 'Post and see results'}
                </button>
                <button type="button" onClick={() => void save(false)} className="btn btn-secondary btn-lg" disabled={saving}>
                  Skip
                </button>
              </div>
            )}
          </form>
        </ChampionReveal>
      </div>
    );
  }

  const match = currentMatch(tournament);
  const status = progress(tournament);

  const handleChoice = (chosen: Item) => {
    if (animation || !match?.a || !match.b) return;
    const loser = chosen.id === match.a.id ? match.b : match.a;
    playSelectionTick();
    setAnimation({ winnerId: chosen.id, loserId: loser.id });
    setTimeout(playSuccessChime, 300);
    clearTimeout(pickTimer.current);
    pickTimer.current = setTimeout(() => {
      setTournament(t => (t ? pick(t, chosen) : t));
      setAnimation(null);
    }, PICK_ANIMATION_MS);
  };

  return (
    <div className="page max-w-6xl pb-16 pt-6 sm:pt-10">
      {meta}
      <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-themed-secondary">{bracket.name}</p>
          <h1 className="font-display text-[2.6rem] font-black leading-none text-themed-primary sm:text-[3.25rem]">
            {roundName(status.roundSize)}
          </h1>
        </div>
        <p className="font-display text-2xl font-bold text-themed-secondary tabular">
          Match {status.matchNumber} of {status.matchesInRound}
        </p>
      </div>

      <div
        className="mb-8 h-1.5 w-full overflow-hidden rounded-full bg-themed-tertiary"
        role="progressbar"
        aria-label="Bracket progress"
        aria-valuemin={0}
        aria-valuemax={status.total}
        aria-valuenow={status.played}
      >
        {/* scaleX instead of width: no layout work while the next match's media is loading */}
        <div
          className="h-full origin-left transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]"
          style={{ transform: `scaleX(${status.played / Math.max(1, status.total)})`, backgroundColor: 'var(--accent-primary)' }}
        />
      </div>

      {match?.a && match.b && (
        // Keyed per match so every preview starts fresh and the entrance animation replays.
        <BattleArena
          key={`${tournament.roundIndex}-${tournament.matchIndex}`}
          a={match.a}
          b={match.b}
          onChoice={handleChoice}
          animation={animation}
        />
      )}

      {bracket.type !== 'image' && (
        <p className="mt-6 text-center text-sm text-themed-tertiary">
          {bracket.type === 'video'
            ? 'Press play on a card to preview the clip, then pick your winner.'
            : 'Play a preview on each card, then pick your winner.'}
        </p>
      )}
    </div>
  );
};

/** Offers the run this tab left unfinished, or finished but didn't save. */
const ResumeNotice: React.FC<{ tournament: TournamentState; onResume: () => void; onDiscard: () => void }> = ({
  tournament, onResume, onDiscard,
}) => {
  const where = tournament.complete
    ? 'You finished it but haven’t saved it yet.'
    : (() => {
      const p = progress(tournament);
      return `${roundName(p.roundSize)}, match ${p.matchNumber} of ${p.matchesInRound}.`;
    })();
  return (
    <div className="notice notice-info mb-6" role="status">
      <p className="font-semibold text-themed-primary">You have a run in progress</p>
      <p className="mt-0.5">{where}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={onResume} className="btn btn-primary">Resume</button>
        <button type="button" onClick={onDiscard} className="btn btn-secondary">Discard it</button>
      </div>
    </div>
  );
};

const ChampionReveal: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <m.div
    initial={{ opacity: 0, transform: 'translateY(12px)' }}
    animate={{ opacity: 1, transform: 'translateY(0px)' }}
    transition={useMoveTransition({ duration: 0.35, ease: EASE_OUT })}
  >
    {children}
  </m.div>
);

const BattleArena: React.FC<{
  a: Item;
  b: Item;
  onChoice: (item: Item) => void;
  animation: Animation | null;
}> = ({ a, b, onChoice, animation }) => (
  <div className="relative grid grid-cols-1 gap-2 md:grid-cols-2 md:gap-6">
    <BattleItem key={a.id} item={a} onSelect={() => onChoice(a)} side="left" animation={animation} />
    <div className="flex items-center justify-center md:hidden" aria-hidden="true">
      <span className="font-display text-[1.9rem] font-black italic leading-none text-themed-primary">VS</span>
    </div>
    <BattleItem key={b.id} item={b} onSelect={() => onChoice(b)} side="right" animation={animation} />
    <div
      className="pointer-events-none absolute left-1/2 top-1/2 z-10 hidden h-20 w-20 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full md:flex"
      style={{ backgroundColor: 'var(--bg-primary)', boxShadow: '0 0 0 6px var(--bg-primary)' }}
      aria-hidden="true"
    >
      <span className="font-display text-[2.2rem] font-black italic leading-none text-themed-primary">VS</span>
    </div>
  </div>
);

const BattleItem: React.FC<{
  item: Item;
  onSelect: () => void;
  side: 'left' | 'right';
  animation: Animation | null;
}> = ({ item, onSelect, side, animation }) => {
  const isWinner = animation?.winnerId === item.id;
  const isLoser = animation?.loserId === item.id;
  const canPick = animation === null;
  const sideColor = side === 'left' ? 'var(--side-a)' : 'var(--side-b)';
  const reduceMotion = useReducedMotion();
  const cardTransition = useMoveTransition({ duration: 0.3, ease: EASE_OUT });
  const winnerBadgeTransition = useMoveTransition({ delay: 0.1, type: 'spring', duration: 0.35, bounce: 0.3 });
  const loserBadgeTransition = useMoveTransition({ delay: 0.1, duration: 0.2, ease: EASE_OUT });

  return (
    // Full transform strings rather than x/scale so the animation stays on the compositor while
    // the new match's iframes and images load.
    <m.div
      initial={{ opacity: 0, transform: `translateX(${side === 'left' ? -24 : 24}px) scale(1)` }}
      animate={{
        opacity: isLoser ? 0.55 : 1,
        transform: `translateX(0px) scale(${isWinner ? 1.02 : isLoser ? 0.97 : 1})`,
      }}
      transition={cardTransition}
      className="relative"
    >
      {/* Clicking the card picks it (mouse convenience); the Pick button is the accessible control. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div
        onClick={() => canPick && onSelect()}
        className={`group card pressable relative flex min-h-[24rem] flex-col overflow-hidden border-2 sm:min-h-[30rem] ${canPick ? 'cursor-pointer [--press-scale:0.99]' : 'cursor-default [--press-scale:1]'}`}
        style={{
          borderColor: isWinner ? 'var(--accent-primary)' : undefined,
          borderTopColor: isWinner ? 'var(--accent-primary)' : sideColor,
          borderTopWidth: 6,
        }}
      >
        <div className="flex min-h-0 flex-1 items-center justify-center p-5 sm:p-6">
          <div className="w-full max-w-md">
            <MediaPreview item={item} />
          </div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-4 border-t border-themed-primary px-5 py-4 sm:px-6">
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-[1.75rem] font-extrabold leading-[1.05] text-themed-primary line-clamp-2">
              {item.title}
            </h2>
            {(isWinner || isLoser) && (
              <p className="mt-1 text-sm font-semibold" style={{ color: isWinner ? 'var(--accent-ink)' : 'var(--text-tertiary)' }}>
                {isWinner ? 'Through to the next round' : 'Knocked out'}
              </p>
            )}
          </div>
          {canPick && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onSelect(); }}
              className="pick-chip shrink-0 rounded-md border px-4 py-2 font-semibold"
              style={{ '--side': sideColor } as React.CSSProperties}
              aria-label={`Pick ${item.title}`}
            >
              Pick
            </button>
          )}
        </div>

        {canPick && (
          <div
            className="pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-200 group-hover:opacity-[0.07]"
            style={{ backgroundColor: sideColor }}
          />
        )}

        {isWinner && (
          <>
            {!reduceMotion && <Confetti sideColor={sideColor} />}
            <m.div
              initial={{ opacity: 0, transform: 'scale(0.85)' }}
              animate={{ opacity: 1, transform: 'scale(1)' }}
              transition={winnerBadgeTransition}
              className="absolute left-4 top-4 z-10 rounded-md px-3 py-1.5 font-display text-lg font-extrabold"
              style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-primary-text)' }}
            >
              Winner
            </m.div>
          </>
        )}

        {isLoser && (
          <m.div
            initial={{ opacity: 0, transform: 'scale(0.9)' }}
            animate={{ opacity: 1, transform: 'scale(1)' }}
            transition={loserBadgeTransition}
            className="absolute right-4 top-4 z-10 rounded-md bg-themed-tertiary px-3 py-1.5 font-display text-lg font-extrabold text-themed-secondary"
          >
            Out
          </m.div>
        )}
      </div>
    </m.div>
  );
};

// Bursts from the card's centre. Offsets are picked once per mount so re-renders don't retarget them.
const Confetti: React.FC<{ sideColor: string }> = ({ sideColor }) => {
  const [pieces] = React.useState(() => Array.from({ length: 12 }, (_, i) => {
    const angle = (i / 12) * Math.PI * 2 + Math.random() * 0.5;
    const distance = 120 + Math.random() * 120;
    return { x: Math.cos(angle) * distance, y: Math.sin(angle) * distance, rotate: Math.random() * 360 };
  }));

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      {pieces.map((piece, i) => (
        <m.div
          key={i}
          className="absolute left-1/2 top-1/2 -ml-[5px] -mt-[5px] h-2.5 w-2.5 rounded-sm"
          style={{ backgroundColor: i % 3 === 0 ? sideColor : 'var(--accent-primary)' }}
          initial={{ opacity: 1, transform: 'translate(0px, 0px) rotate(0deg) scale(0.5)' }}
          animate={{
            opacity: [1, 1, 0],
            transform: `translate(${piece.x}px, ${piece.y}px) rotate(${piece.rotate}deg) scale(1)`,
          }}
          transition={{ duration: 0.9, delay: i * 0.02, ease: EASE_OUT }}
        />
      ))}
    </div>
  );
};

// LazyMotion + `m` ships only the DOM animation features this page uses, not all of framer-motion.
const BracketPageWithMotion: React.FC = () => (
  <LazyMotion features={domAnimation} strict>
    <BracketPage />
  </LazyMotion>
);

export default BracketPageWithMotion;
