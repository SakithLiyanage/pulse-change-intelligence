import { useEffect, useRef, useState } from 'react';
import { LevelPill } from './ui';

const STEPS = [
  ['Point at one sentence', 'Click any element with the browser extension. PULSE remembers its words and surroundings as well as its position, so it can find it again after a redesign.'],
  ['The noise fades out', 'Timestamps, view counters, rotating banners. PULSE filters them out before it compares anything, and learns from what you dismiss.'],
  ['The meaning changes', 'The wording is new and the date is five days earlier. PULSE reads both versions and works out what is different.'],
  ['You hear about it once', 'By browser notification, email, Slack, Discord or a signed webhook. Set quiet hours, or swap single alerts for a daily or weekly summary.'],
] as const;

/** One example page that acts out each step as its text scrolls through the middle of the screen. */
export function Story() {
  const [step, setStep] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const o = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) setStep([...list.current!.children].indexOf(e.target));
    }, { rootMargin: '-55% 0px -44% 0px' });
    for (const li of list.current!.children) o.observe(li);
    return () => o.disconnect();
  }, []);
  return (
    <section className="story" aria-label="How it works">
      <ol ref={list}>
        {STEPS.map(([title, text], i) => (
          <li key={title} className={i === step ? 'on' : ''}><div><h2>{title}</h2><p>{text}</p></div></li>
        ))}
      </ol>
      <div className="story-stage" aria-hidden="true">
        <div className={`mock s${step}`}>
          <div className="mock-bar"><i /><i /><i /><span>example.edu/admissions</span></div>
          <div className="mock-page">
            <b>Graduate admissions</b>
            <div className="mock-noise"><span>Updated <s className="old">5 minutes ago</s><s className="new">2 hours ago</s></span><em>Ignored</em></div>
            <p className="mock-lines"><i /><i /><i /></p>
            <div className="mock-target">
              <i className="mock-scan" />
              <span className="old">Applications close on January 20.</span>
              <span className="new">Final application deadline: January 15.</span>
              <svg viewBox="0 0 24 24"><path d="M5 3l14 8-6.2 1.6L10 19z" /></svg>
            </div>
            <p className="mock-lines"><i /><i /></p>
            <div className="mock-noise"><span><s className="old">1,204</s><s className="new">1,377</s> people viewed this</span><em>Ignored</em></div>
          </div>
          <div className="mock-alert">
            <LevelPill level="high" />
            <strong>Deadline moved earlier by 5 days</strong>
            <span>January 20, 2027 → January 15, 2027</span>
          </div>
        </div>
      </div>
    </section>
  );
}
