use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Tunnel,
    Proxy,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Candidate {
    pub id: String,
    pub generation: u64,
    pub engine: String,
    pub modes: Vec<Mode>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    Start {
        attempt: u64,
        candidate: Candidate,
        mode: Mode,
    },
    Probe {
        attempt: u64,
    },
    Stop {
        attempt: u64,
    },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    AuthorizationRequired,
    Ready,
    Healthy,
    Failed,
    Stopped,
    StopFailed,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Idle,
    Starting,
    Authorizing,
    Probing,
    Online,
    Stopping,
    Waiting,
    Blocked,
}

#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub phase: Phase,
    pub attempt: u64,
    pub candidate_id: Option<String>,
    pub retry_at_ms: Option<u64>,
}

pub struct Switcher {
    candidates: Vec<Candidate>,
    mode: Mode,
    phase: Phase,
    attempt: u64,
    active: Option<String>,
    wanted: bool,
    deadline: u64,
    now: u64,
    failures: HashMap<String, (u32, u64)>,
}

impl Default for Switcher {
    fn default() -> Self {
        Self {
            candidates: vec![],
            mode: Mode::Tunnel,
            phase: Phase::Idle,
            attempt: 0,
            active: None,
            wanted: false,
            deadline: 0,
            now: 0,
            failures: HashMap::new(),
        }
    }
}

impl Switcher {
    pub fn configure(
        &mut self,
        candidates: Vec<Candidate>,
        mode: Mode,
        now: u64,
    ) -> Result<Vec<Action>, &'static str> {
        let mut ids = HashSet::new();
        if candidates.len() > 4096
            || candidates.iter().any(|c| {
                c.id.is_empty()
                    || c.id.len() > 256
                    || c.generation == 0
                    || c.engine.is_empty()
                    || c.modes.is_empty()
                    || !ids.insert(c.id.clone())
            })
        {
            return Err("invalid_candidates");
        }
        self.advance_clock(now)?;
        let active_changed = self.active.as_ref().is_some_and(|id| {
            self.candidates.iter().find(|c| &c.id == id) != candidates.iter().find(|c| &c.id == id)
        });
        let mode_changed = self.mode != mode;
        self.candidates = candidates;
        self.mode = mode;
        if active_changed || mode_changed {
            return Ok(self.begin_stop());
        }
        Ok(self.start_next())
    }

    pub fn connect(&mut self, now: u64) -> Result<Vec<Action>, &'static str> {
        self.advance_clock(now)?;
        if self.phase == Phase::Blocked {
            return Err("engine_cleanup_required");
        }
        self.wanted = true;
        Ok(self.start_next())
    }

    pub fn disconnect(&mut self, now: u64) -> Result<Vec<Action>, &'static str> {
        self.advance_clock(now)?;
        self.wanted = false;
        Ok(self.begin_stop())
    }

    pub fn event(
        &mut self,
        attempt: u64,
        event: Event,
        now: u64,
    ) -> Result<Vec<Action>, &'static str> {
        self.advance_clock(now)?;
        if attempt != self.attempt || self.active.is_none() {
            return Ok(vec![]);
        }
        match event {
            Event::AuthorizationRequired if self.phase == Phase::Starting => {
                self.phase = Phase::Authorizing;
                self.deadline = self.now.saturating_add(300_000);
                Ok(vec![])
            }
            Event::Ready if matches!(self.phase, Phase::Starting | Phase::Authorizing) => {
                self.phase = Phase::Probing;
                let bypass = self.candidates.iter().any(|candidate| {
                    Some(&candidate.id) == self.active.as_ref()
                        && candidate.engine.starts_with("bypass-")
                });
                self.deadline = self
                    .now
                    .saturating_add(if bypass { 35_000 } else { 15_000 });
                Ok(vec![Action::Probe { attempt }])
            }
            Event::Healthy if self.phase == Phase::Probing => {
                self.phase = Phase::Online;
                if let Some(id) = &self.active {
                    self.failures.remove(id);
                }
                Ok(vec![])
            }
            Event::Failed
                if matches!(
                    self.phase,
                    Phase::Starting | Phase::Authorizing | Phase::Probing | Phase::Online
                ) =>
            {
                self.record_failure();
                Ok(self.begin_stop())
            }
            Event::Stopped if matches!(self.phase, Phase::Stopping | Phase::Blocked) => {
                self.active = None;
                self.phase = Phase::Idle;
                Ok(self.start_next())
            }
            Event::StopFailed if self.phase == Phase::Stopping => {
                self.phase = Phase::Blocked;
                self.wanted = false;
                Ok(vec![])
            }
            _ => Ok(vec![]),
        }
    }

    pub fn tick(&mut self, now: u64) -> Result<Vec<Action>, &'static str> {
        self.advance_clock(now)?;
        if now >= self.deadline {
            match self.phase {
                Phase::Starting | Phase::Authorizing | Phase::Probing => {
                    self.record_failure();
                    return Ok(self.begin_stop());
                }
                Phase::Stopping => {
                    self.phase = Phase::Blocked;
                    self.wanted = false;
                }
                Phase::Waiting => return Ok(self.start_next()),
                _ => (),
            }
        }
        Ok(vec![])
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            phase: self.phase,
            attempt: self.attempt,
            candidate_id: self.active.clone(),
            retry_at_ms: (self.phase == Phase::Waiting).then_some(self.deadline),
        }
    }

    fn advance_clock(&mut self, now: u64) -> Result<(), &'static str> {
        if now < self.now {
            return Err("monotonic_clock_regressed");
        }
        self.now = now;
        Ok(())
    }

    fn start_next(&mut self) -> Vec<Action> {
        if !self.wanted || self.active.is_some() || self.phase == Phase::Blocked {
            return vec![];
        }
        let eligible: Vec<_> = self
            .candidates
            .iter()
            .filter(|c| c.modes.contains(&self.mode))
            .collect();
        let ready = eligible.iter().find(|c| {
            self.failures
                .get(&c.id)
                .is_none_or(|(_, retry)| *retry <= self.now)
        });
        if let Some(candidate) = ready {
            let Some(attempt) = self.attempt.checked_add(1) else {
                self.phase = Phase::Blocked;
                self.wanted = false;
                return vec![];
            };
            self.attempt = attempt;
            self.active = Some(candidate.id.clone());
            self.phase = Phase::Starting;
            self.deadline = self.now.saturating_add(45_000);
            return vec![Action::Start {
                attempt,
                candidate: (*candidate).clone(),
                mode: self.mode,
            }];
        }
        if let Some(retry) = eligible
            .iter()
            .filter_map(|c| self.failures.get(&c.id).map(|(_, retry)| *retry))
            .min()
        {
            self.phase = Phase::Waiting;
            self.deadline = retry;
        } else {
            self.phase = Phase::Idle;
        }
        vec![]
    }

    fn begin_stop(&mut self) -> Vec<Action> {
        if self.active.is_some() && !matches!(self.phase, Phase::Stopping | Phase::Blocked) {
            self.phase = Phase::Stopping;
            self.deadline = self.now.saturating_add(15_000);
            vec![Action::Stop {
                attempt: self.attempt,
            }]
        } else {
            if self.active.is_none() {
                self.phase = Phase::Idle;
            }
            vec![]
        }
    }

    fn record_failure(&mut self) {
        if let Some(id) = &self.active {
            let failure = self.failures.entry(id.clone()).or_default();
            failure.0 = failure.0.saturating_add(1);
            let delay = 1000_u64.saturating_mul(1 << failure.0.min(8));
            failure.1 = self.now.saturating_add(delay.min(120_000));
        }
    }
}
