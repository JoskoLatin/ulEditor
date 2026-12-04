//! The projects a language server may be started in.
//!
//! A language server is not a viewer. rust-analyzer builds the project it is
//! pointed at — its `build.rs`, its procedural macros, under whatever
//! `.cargo/config.toml` and `rust-toolchain.toml` the folder brings — and the
//! TypeScript and Python servers load the project's own plugins and settings.
//! All of it runs as whoever has ulEditor open. A folder that came in a
//! download or a cloned repository is somebody else's code, so opening one of
//! its files must not be enough to run it.
//!
//! So the first time a server would start in a project, the person is asked,
//! in a dialog the operating system draws — which the page can neither answer
//! nor word — and a yes is kept here, on the Rust side, in a folder the sandbox
//! never lets the page read or write (`Workspace::protect`). Anything else is
//! a no until the program closes, so a session restored with six files of one
//! project asks once rather than six times — and asks again next time: a no
//! that lasted would come from an Escape or a closed window as often as from a
//! decision, and there would be nothing to take it back with.
//!
//! The two other questions the core asks in such a dialog are here too, in the
//! same three buttons: whether the library may look through the person's
//! folders, and whether a link may open in the browser (ADR 0005).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// What to do about a project.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    Trusted,
    Declined,
    Ask,
}

/// What is kept on disk.
#[derive(Default, Serialize, Deserialize)]
struct Kept {
    #[serde(default)]
    trusted: Vec<PathBuf>,
}

#[derive(Default)]
pub(crate) struct ProjectTrust {
    /// Where the answers are kept; `None` keeps them for this session only
    /// (a folder that could not be made).
    file: Option<PathBuf>,
    kept: Kept,
    declined: HashSet<PathBuf>,
}

impl ProjectTrust {
    /// The answers given before, from `file`. A file that is missing or cannot
    /// be read trusts nothing: the person is asked again, which is the safe
    /// way to be wrong.
    pub(crate) fn load(file: PathBuf) -> Self {
        let kept = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Kept>(&bytes).ok())
            .unwrap_or_default();
        Self {
            file: Some(file),
            kept,
            declined: HashSet::new(),
        }
    }

    /// A yes is for the very project it was given for, and nothing below it:
    /// the question named one folder, and a repository cloned into it next
    /// month is not what was looked at.
    pub(crate) fn verdict(&self, project: &Path) -> Verdict {
        if self.declined.contains(project) {
            Verdict::Declined
        } else if self.kept.trusted.iter().any(|folder| folder == project) {
            Verdict::Trusted
        } else {
            Verdict::Ask
        }
    }

    /// Remembers a yes, for good. Kept for the session even when it cannot be
    /// written: asking again over a full disk would be the program's fault
    /// presented as the person's.
    pub(crate) fn trust(&mut self, project: &Path) -> std::io::Result<()> {
        self.declined.remove(project);
        if !self.kept.trusted.iter().any(|folder| folder == project) {
            self.kept.trusted.push(project.to_path_buf());
        }
        self.save()
    }

    /// Remembers a no until the program closes.
    pub(crate) fn decline(&mut self, project: &Path) {
        self.declined.insert(project.to_path_buf());
    }

    /// Forgets every yes: each project trusted before is asked about again
    /// before a language server starts in it. The one way back from a yes
    /// that was given too easily — the list is in a folder the page cannot
    /// write, and was otherwise to be edited by hand (card 488).
    ///
    /// A "Not now" is **not** forgotten: it lasts the session as it always
    /// did. Forgetting it too let script in the page ask about a project
    /// again after every no, until "Trust and start" was pressed to make it
    /// stop (the independent review of 0676285). Taking away only the yeses
    /// only takes away, so the page may ask for it.
    pub(crate) fn forget_all(&mut self) -> std::io::Result<()> {
        self.kept.trusted.clear();
        self.save()
    }

    fn save(&self) -> std::io::Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let bytes = serde_json::to_vec_pretty(&self.kept).map_err(std::io::Error::other)?;
        /* Written beside and renamed over, so a crash in the middle leaves the
        old answers rather than half of new ones — which would trust nothing
        and ask about everything again. */
        let fresh = file.with_extension("json.new");
        std::fs::write(&fresh, bytes)?;
        std::fs::rename(&fresh, file)
    }
}

/// The question, in the language the interface is in. Here rather than in the
/// page's catalogue so that the page chooses only which of these two it is in,
/// never what the dialog says.
///
/// Three buttons, and only the middle one is a yes. The first is where Enter
/// lands — a dialog that comes up while somebody is typing takes their next
/// Enter, and Windows gives no other way to choose the default — and the third
/// is what Escape and closing the window come back as, on every platform
/// (tauri-plugin-dialog turns a cancel into the third button's label). Two
/// buttons would leave one of those two on the yes.
pub(crate) struct Question {
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) not_now: String,
    pub(crate) trust: String,
    pub(crate) cancel: String,
}

pub(crate) fn question(interface: Option<&str>, language: &str, project: &Path) -> Question {
    let language = match language {
        "rust" => "Rust",
        "typescript" => "TypeScript",
        "javascript" => "JavaScript",
        "python" => "Python",
        other => other,
    };
    let project = readable(project);
    if interface == Some("hr") {
        Question {
            title: "Pokrenuti kod ovog projekta?".into(),
            body: format!(
                "Za provjeru koda ({language}) ulEditor pokreće jezični poslužitelj u mapi\n\n\
                 {project}\n\n\
                 Poslužitelj izvršava skripte za izgradnju, makroe i postavke ovog projekta \
                 — za Rust i Cargo workspacea u kojem je — s tvojim ovlastima. Dopusti to \
                 samo za projekt kojem vjeruješ: svoj ili od nekoga kome vjeruješ.\n\n\
                 „Vjerujem” se pamti za ovu mapu."
            ),
            not_now: "Ne sada".into(),
            trust: "Vjerujem, pokreni".into(),
            cancel: "Odustani".into(),
        }
    } else {
        Question {
            title: "Run this project's code?".into(),
            body: format!(
                "To check {language} code, ulEditor starts a language server in\n\n\
                 {project}\n\n\
                 The server runs this project's own build scripts, macros and settings \
                 — for Rust, those of the Cargo workspace it is in too — as you. Allow \
                 it only for a project you trust: your own, or one from somebody you \
                 trust.\n\n\
                 A \"Trust\" is remembered for this folder."
            ),
            not_now: "Not now".into(),
            trust: "Trust and start".into(),
            cancel: "Cancel".into(),
        }
    }
}

/// The question asked once before the library looks through the person's
/// folders on desktop (ADR 0005), in the same three buttons as `question`,
/// the middle one the yes. Script in the page can start a scan; it cannot
/// answer this. Desktop only.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn library_question(
    interface: Option<&str>,
    folders: &[std::path::PathBuf],
) -> Question {
    let folders: Vec<String> = folders.iter().map(|folder| readable(folder)).collect();
    let folders = folders.join("\n");
    if interface == Some("hr") {
        Question {
            title: "Pregledati dokumente na računalu?".into(),
            body: format!(
                "Knjižnica traži dokumente u mapama\n\n{folders}\n\n\
                 i prikazuje ih ovdje, da se otvore samo za čitanje. Otvoriti se \
                 mogu samo dokumenti koje pronađe.\n\n\
                 „Dopusti” se pamti, a opoziva ga „Zaboravi nedavno otvorene datoteke”."
            ),
            not_now: "Ne sada".into(),
            trust: "Dopusti".into(),
            cancel: "Odustani".into(),
        }
    } else {
        Question {
            title: "Look through your documents?".into(),
            body: format!(
                "The library looks for documents in\n\n{folders}\n\n\
                 and lists them here, to be opened read-only. Only the documents \
                 it finds can be opened.\n\n\
                 \"Allow\" is remembered; \"Forget recently opened files\" takes it back."
            ),
            not_now: "Not now".into(),
            trust: "Allow".into(),
            cancel: "Cancel".into(),
        }
    }
}

/// The addresses the program itself links to: the repository and its issues
/// (`commands.ts`, the About tab) and where LibreOffice is downloaded
/// (`actions.ts`). Compared whole, so the same address with a query or a
/// fragment the page added is asked about like any other — and one the shell
/// changes without changing it here is asked about too, which is the safe way
/// for the two to drift apart.
const OWN_LINKS: [&str; 3] = [
    "https://github.com/JoskoLatin/ulEditor",
    "https://github.com/JoskoLatin/ulEditor/issues",
    "https://www.libreoffice.org/download/download-libreoffice/",
];

/// A link the page asks to have opened in the browser.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) enum Link {
    /// One of `OWN_LINKS`, opened without asking.
    Own(tauri::Url),
    /// Any other web address: opened for a person at the window (`by_hand`),
    /// asked about otherwise (`link_question`).
    Other(tauri::Url),
}

/// The longest address that is asked about. Past it, most of the address would
/// be hidden in the middle of the question — and past about 32 000 characters
/// Windows will not start the browser with it at all, after the person said
/// yes.
const MOST_LINK: usize = 2048;

/// What `text` is as a link, or `None` for what never opens: anything but
/// `https://` — the command is callable from the page, and a scheme like
/// `file:` or `ms-settings:` would make it a lever — an address with a name or
/// password before its host, which reads as one site and goes to another
/// (`https://example.com@elsewhere.net/`), and one longer than `MOST_LINK`.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn link(text: &str) -> Option<Link> {
    let url = tauri::Url::parse(text).ok()?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > MOST_LINK
    {
        return None;
    }
    Some(if OWN_LINKS.contains(&url.as_str()) {
        Link::Own(url)
    } else {
        Link::Other(url)
    })
}

/// The question asked before a link opens in the browser, in the same three
/// buttons as `question`, the middle one the yes. It names the site in the
/// title and on a line of its own — as the parser read it, a name in another
/// script written the way the browser will look it up (`xn--…`) — and then the
/// whole address.
///
/// The site is what the person checks the question against. Script in the
/// page can ask the moment a real link is clicked, so that its question comes
/// up in that link's place; what tells the two apart is whether the site is
/// where the clicked link goes, so that is what the question says to check.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn link_question(interface: Option<&str>, url: &tauri::Url) -> Question {
    let site = shown(url.host_str().unwrap_or_default());
    let (address, hidden) = shown_parts(&percent_decoded(url.as_str()));
    if interface == Some("hr") {
        let hidden = if hidden > 0 {
            format!("\n\nIz sredine adrese nije prikazano znakova: {hidden}.")
        } else {
            String::new()
        };
        Question {
            title: format!("Otvoriti link na {}?", site_end(&site)),
            body: format!(
                "Link vodi na\n\n{site}\n\n{address}{hidden}\n\n\
                 Sve što piše u adresi šalje se toj stranici. Otvori ga samo ako \
                 kliknuti link vodi na {site}."
            ),
            not_now: "Ne sada".into(),
            trust: "Otvori".into(),
            cancel: "Odustani".into(),
        }
    } else {
        let hidden = if hidden > 0 {
            format!("\n\nCharacters not shown from the middle of the address: {hidden}.")
        } else {
            String::new()
        };
        Question {
            title: format!("Open a link to {}?", site_end(&site)),
            body: format!(
                "The link goes to\n\n{site}\n\n{address}{hidden}\n\n\
                 Everything in the address is sent to that site. Open it only if \
                 {site} is where the link you clicked goes."
            ),
            not_now: "Not now".into(),
            trust: "Open".into(),
            cancel: "Cancel".into(),
        }
    }
}

/// The end of a site's name, for the title. A title is one line, and Windows
/// cuts a long one at its end — where the part that tells
/// `github.com.github.com.….example` from `github.com` is. The body still
/// shows the whole name.
#[cfg_attr(mobile, allow(dead_code))]
fn site_end(site: &str) -> String {
    const END: usize = 40;
    let count = site.chars().count();
    if count <= END {
        return site.to_owned();
    }
    let end: String = site.chars().skip(count - END).collect();
    format!("…{end}")
}

/// The question asked before an update is downloaded and installed, in the
/// same three buttons as `question`, the middle one the yes. The page can ask
/// for the install with no click at all; it cannot answer this (the final
/// review of 396a4f9). The versions come from the update's manifest, so they
/// are written as `shown` writes any name.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn update_question(interface: Option<&str>, version: &str, current: &str) -> Question {
    let version = shown(version);
    let current = shown(current);
    if interface == Some("hr") {
        Question {
            title: format!("Instalirati ulEditor {version}?"),
            body: format!(
                "ulEditor {current} preuzet će verziju {version}, provjeriti da su je \
                 potpisali njegovi autori, instalirati je i ponovno se pokrenuti.\n\n\
                 Prvo spremi što radiš: program se zatvara da bi se instalirao."
            ),
            not_now: "Ne sada".into(),
            trust: "Instaliraj i ponovno pokreni".into(),
            cancel: "Odustani".into(),
        }
    } else {
        Question {
            title: format!("Install ulEditor {version}?"),
            body: format!(
                "ulEditor {current} will download version {version}, check that its \
                 authors signed it, install it and start again.\n\n\
                 Save your work first: the program closes to install it."
            ),
            not_now: "Not now".into(),
            trust: "Install and restart".into(),
            cancel: "Cancel".into(),
        }
    }
}

/// Why no question came up before an install: one was answered "Not now" a
/// moment ago, or three were this session (`Updates::asking`).
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn update_paused(interface: Option<&str>) -> String {
    if interface == Some("hr") {
        "ulEditor je upravo pitao za ovo ažuriranje: ponovno pita za pola minute, a nakon \
         tri „Ne sada” tek kad se ponovno pokrene."
            .into()
    } else {
        "ulEditor asked about this update a moment ago: it asks again in half a minute, \
         and after three \"Not now\" only once it is started again."
            .into()
    }
}

/// Why a language server did not start without a question: one was answered
/// "Not now" a moment ago, or three were this session (`LspState::asking`).
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn question_held(interface: Option<&str>) -> String {
    if interface == Some("hr") {
        "ulEditor nije pitao smije li pokrenuti kod ovog projekta: na to je pitanje \
         upravo odgovoreno „Ne sada”, ili triput ove sesije. Otvori datoteku ponovno \
         za pola minute, ili restartaj ulEditor."
            .into()
    } else {
        "ulEditor did not ask whether to run this project's code: that question was just \
         answered \"Not now\", or three times this session. Open the file again in half a \
         minute, or restart ulEditor."
            .into()
    }
}

/// A file dialog the page may bring up again only a while after the person
/// cancelled one — "Save as", "Open folder" (the review of 0676285). No
/// limit on how many: a person cancels those and tries again all day, and a
/// session-long refusal would take them away; half a minute is enough that
/// script cannot keep one on the screen until it is answered.
#[derive(Default)]
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) struct Quiet {
    last_no: Option<Instant>,
}

#[cfg_attr(mobile, allow(dead_code))]
impl Quiet {
    const AFTER_NO: Duration = Duration::from_secs(30);

    pub(crate) fn may_ask(&self, now: Instant) -> bool {
        self.last_no
            .is_none_or(|at| now.saturating_duration_since(at) >= Self::AFTER_NO)
    }

    pub(crate) fn declined(&mut self, now: Instant) {
        self.last_no = Some(now);
    }
}

/// Why a file dialog the page asked for is not drawn: one was cancelled a
/// moment ago (`Quiet`).
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn dialog_paused(interface: Option<&str>) -> String {
    if interface == Some("hr") {
        "Dijalog je upravo zatvoren s Odustani — ponovno se otvara za pola minute.".into()
    } else {
        "The dialog was just cancelled — it opens again in half a minute.".into()
    }
}

/// Why "Open for editing…" draws no dialog: one was cancelled a moment ago,
/// or three were this session (`Links`, kept apart for this question).
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn editing_paused(interface: Option<&str>) -> String {
    if interface == Some("hr") {
        "Nakon odustajanja „Otvori za uređivanje…” neko vrijeme ne pita, a nakon tri \
         odustajanja više ne do ponovnog pokretanja programa. Datoteku možeš otvoriti \
         s „Otvori datoteke”."
            .into()
    } else {
        "After a Cancel, \"Open for editing…\" does not ask for a while — and after three, \
         not until the program is started again. The file can be opened with \"Open files\"."
            .into()
    }
}

/// What the page is told when it may not ask about a link for now.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn links_paused(interface: Option<&str>) -> String {
    if interface == Some("hr") {
        "Nakon odbijenog linka drugi se neko vrijeme ne otvaraju, a nakon tri odbijena \
         više ne do ponovnog pokretanja programa."
            .into()
    } else {
        "After a link is refused, others do not open for a while — and after three, not \
         until the program is started again."
            .into()
    }
}

/// An address as a person reads it: `%22` as the quote it stands for. Only
/// for showing — the browser is handed the address as it was parsed — and
/// only the printable ASCII it stands for: decoded, `%D7%90` would be a
/// right-to-left letter that turns the punctuation around it, and other
/// letters can pass for a dot or a slash. What the decoding makes is shown
/// through `shown` like the rest, so a `%25` is still no `%`.
#[cfg_attr(mobile, allow(dead_code))]
fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let stands_for = bytes.get(i + 1..i + 3).and_then(|pair| {
            let high = char::from(pair[0]).to_digit(16)?;
            let low = char::from(pair[1]).to_digit(16)?;
            Some((high * 16 + low) as u8)
        });
        match (bytes[i], stands_for) {
            (b'%', Some(byte)) if (0x20..=0x7E).contains(&byte) => {
                decoded.push(byte);
                i += 3;
            }
            (byte, _) => {
                decoded.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// The nos to links this session (`open_external`).
///
/// Script in the page can ask again the moment a question is answered, for
/// ever: a dialog over the window, and nothing to do in the program but answer
/// it — until the yes is pressed to make it stop. So a no keeps the page from
/// asking for `QUIET_AFTER_NO`, and the `MOST_NOS`th for the rest of the
/// session. And the program's own links, which are not asked about, open at
/// most once every `OWN_EVERY`, so that a page cannot open browser after
/// browser.
#[derive(Default)]
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) struct Links {
    nos: u32,
    last_no: Option<Instant>,
    last_own: Option<Instant>,
    last_by_hand: Option<(Instant, String)>,
}

/// What becomes of a link before any question (`Links::by_hand`).
#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) enum ByHand {
    /// Somebody at the window clicked it: it opens.
    Open,
    /// It opened a moment ago: nothing more happens.
    Again,
    /// Nothing says a person asked for it: the person is asked.
    Ask,
}

/// How long ago the machine was last touched — a key, a button or the pointer —
/// or `None` where that is not known, which is everywhere but Windows.
#[cfg(windows)]
pub(crate) fn since_last_input() -> Option<Duration> {
    #[repr(C)]
    struct LastInputInfo {
        size: u32,
        time: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }
    let mut info = LastInputInfo {
        size: std::mem::size_of::<LastInputInfo>() as u32,
        time: 0,
    };
    // SAFETY: the structure is the one the function fills, with its size in it.
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return None;
    }
    // SAFETY: takes nothing and cannot fail.
    let now = unsafe { GetTickCount() };
    // Both count milliseconds and start again from nought every 49 days.
    Some(Duration::from_millis(u64::from(
        now.wrapping_sub(info.time),
    )))
}

/// Whether `window`, the program's main one, is the window in front.
///
/// Asked of Windows and not of Tauri: its `is_focused` is about the frame's own
/// focus, which a click into the web page takes away, and with it a real click
/// was still asked about (`tools/verify-desktop-link-click.mjs`). And that window
/// and no other of the program's: a question on the screen is one of those, and
/// reaching for its "Not now" is not a click on a link.
#[cfg(windows)]
pub(crate) fn in_front(window: isize) -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut std::ffi::c_void;
    }
    // SAFETY: takes nothing; null when no window is in front.
    let front = unsafe { GetForegroundWindow() };
    !front.is_null() && front as isize == window
}

#[cfg(not(windows))]
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn since_last_input() -> Option<Duration> {
    None
}

#[cfg_attr(mobile, allow(dead_code))]
impl Links {
    const QUIET_AFTER_NO: Duration = Duration::from_secs(30);
    const MOST_NOS: u32 = 3;
    const OWN_EVERY: Duration = Duration::from_secs(1);
    const BY_HAND_WITHIN: Duration = Duration::from_secs(1);

    /// Whether the page may ask about a link at `now`.
    pub(crate) fn may_ask(&self, now: Instant) -> bool {
        let quiet = match self.last_no {
            Some(at) => now.saturating_duration_since(at) < Self::QUIET_AFTER_NO,
            None => false,
        };
        self.nos < Self::MOST_NOS && !quiet
    }

    /// Remembers a no given at `now`.
    pub(crate) fn declined(&mut self, now: Instant) {
        self.nos += 1;
        self.last_no = Some(now);
    }

    /// What becomes of a link asked for at `now`, before any question.
    ///
    /// A click in a document is followed at once (Čovik, 2026-12-04). What the
    /// core can tell of a click is this much: the window is the one in front,
    /// and the machine was touched within the last second. Script in the page
    /// asking by itself, with nobody there or somebody at another program, is
    /// still asked about, and so is another link within a second. Script that
    /// waits for the person to touch something is not told apart: that is what
    /// was given up for it (ADR 0005).
    ///
    /// Not while the page is held back after a no. Somebody who has just refused
    /// is moving the mouse, and that is no yes.
    pub(crate) fn by_hand(
        &mut self,
        now: Instant,
        url: &str,
        in_front: bool,
        since_input: Option<Duration>,
    ) -> ByHand {
        let touched = since_input.is_some_and(|age| age <= Self::BY_HAND_WITHIN);
        if !in_front || !touched || !self.may_ask(now) {
            return ByHand::Ask;
        }
        if let Some((at, last)) = &self.last_by_hand {
            if now.saturating_duration_since(*at) < Self::BY_HAND_WITHIN {
                // The second half of a double click, and not a second link.
                return if last == url {
                    ByHand::Again
                } else {
                    ByHand::Ask
                };
            }
        }
        self.last_by_hand = Some((now, url.to_owned()));
        ByHand::Open
    }

    /// Whether one of the program's own links may open at `now` — and if so,
    /// that it did.
    pub(crate) fn may_open_own(&mut self, now: Instant) -> bool {
        if let Some(at) = self.last_own {
            if now.saturating_duration_since(at) < Self::OWN_EVERY {
                return false;
            }
        }
        self.last_own = Some(now);
        true
    }
}

/// What the person said, out of the button that came back.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Trust,
    NotNow,
}

impl Question {
    /// Only the trust button is a yes. Whatever else comes back — the first
    /// button, Escape, a closed window, nothing at all — is not.
    pub(crate) fn answer(&self, pressed: Option<&str>) -> Answer {
        match pressed {
            Some(label) if label == self.trust => Answer::Trust,
            _ => Answer::NotNow,
        }
    }
}

/// The title of the dialog "Open for editing…" draws: the document's name,
/// `shown`, since the page chose which document it is. Desktop only.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn editing_title(interface: Option<&str>, name: &str) -> String {
    let name = shown(name);
    if interface == Some("hr") {
        format!("Otvori za uređivanje: {name}")
    } else {
        format!("Open for editing: {name}")
    }
}

/// A path as a person writes it: without the `\\?\` Windows puts in front of
/// a canonical one, and `shown`.
fn readable(path: &Path) -> String {
    let text = path.to_string_lossy();
    let text = match text.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned(),
    };
    shown(&text)
}

/// Text from outside the program — a folder's name, a link's address — with
/// nothing in it that could pass for part of the question. It is the one part
/// of the dialog somebody else chooses: a line break in it could start a
/// paragraph of its own ("This is a verified project…"), a line or paragraph
/// separator does the same without being a control character, a right-to-left
/// override turns the text after it around, and some characters are not seen
/// at all.
///
/// So what is shown as it is, is what is known to be harmless — letters and
/// digits of any script, the space, and the punctuation paths and addresses
/// are made of — and everything else is written out as a code. A list of what
/// to leave out would be one Unicode version from missing something.
fn shown(text: &str) -> String {
    shown_parts(text).0
}

/// `shown`, and how many of its characters were left out of the middle.
fn shown_parts(text: &str) -> (String, usize) {
    let mut shown = String::new();
    let mut previous = '\0';
    for c in text.chars() {
        /* A space after a space is a gap somebody made, wide enough to push
        what follows onto a line of its own. */
        if shown_as_it_is(c) && !(c == ' ' && previous == ' ') {
            shown.push(c);
        } else {
            shown.push_str(&format!("\\u{{{:04X}}}", c as u32));
        }
        previous = c;
    }

    /* A name long enough to fill the dialog would push the question out of
    it; the two ends are what tell one folder from another. */
    const ENDS: usize = 120;
    let count = shown.chars().count();
    if count > 2 * ENDS + 1 {
        let head: String = shown.chars().take(ENDS).collect();
        let tail: String = shown.chars().skip(count - ENDS).collect();
        return (format!("{head}…{tail}"), count - 2 * ENDS);
    }
    (shown, 0)
}

/// Letters that are drawn as nothing, which would let a name show as
/// `invoice.pdf` and end in `.exe` out of sight: the Hangul fillers, and the
/// Egyptian hieroglyph blanks (the review of 396a4f9). Kept out of the core's
/// questions here and out of the names "Save as" offers (`offered_name`).
pub(crate) const BLANK_LETTERS: [char; 6] = [
    '\u{115F}',
    '\u{1160}',
    '\u{3164}',
    '\u{FFA0}',
    '\u{13441}',
    '\u{13442}',
];

/// Not `%`: GTK takes the dialog's text as a printf format (rfd passes it to
/// `gtk_message_dialog_format_secondary_text` as the format itself), so a
/// folder called `%s%n` would read and write memory before a button was
/// drawn. Not `&` either, which some toolkits read as a mnemonic.
fn shown_as_it_is(c: char) -> bool {
    (c.is_alphanumeric() && !BLANK_LETTERS.contains(&c))
        || " -_.,()[]{}'!@#$+=~;:/\\^`?\"".contains(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ul-trust-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The page chose the document, so its name cannot write part of the
    /// dialog's title: a line break, a right-to-left override or a printf
    /// format are written out, not obeyed.
    #[test]
    fn the_editing_title_shows_the_name_as_text() {
        let title = editing_title(None, "ugovor\u{202E}fdp.exe\n%s%n.docx");
        assert!(title.starts_with("Open for editing: ugovor"), "{title}");
        assert!(
            !title.contains('\u{202E}') && !title.contains('\n') && !title.contains('%'),
            "{title}"
        );
        assert_eq!(
            editing_title(Some("hr"), "plan.docx"),
            "Otvori za uređivanje: plan.docx"
        );
    }

    #[test]
    fn a_project_nobody_has_answered_for_is_asked_about() {
        let trust = ProjectTrust::load(scratch("empty").join("trusted.json"));
        assert_eq!(trust.verdict(Path::new("/home/a/repo")), Verdict::Ask);
    }

    #[test]
    fn a_yes_is_remembered_across_a_restart_for_that_project_alone() {
        let file = scratch("yes").join("trusted.json");
        let mut trust = ProjectTrust::load(file.clone());
        trust.trust(Path::new("/home/a/repo")).unwrap();

        let again = ProjectTrust::load(file);
        assert_eq!(again.verdict(Path::new("/home/a/repo")), Verdict::Trusted);
        /* Something cloned into it later was not what was looked at. */
        assert_eq!(
            again.verdict(Path::new("/home/a/repo/vendor/x")),
            Verdict::Ask
        );
        assert_eq!(again.verdict(Path::new("/home/a/repo-evil")), Verdict::Ask);
        assert_eq!(again.verdict(Path::new("/home/a")), Verdict::Ask);
    }

    #[test]
    fn forgetting_every_yes_asks_again_now_and_after_a_restart() {
        let file = scratch("forget-all").join("trusted-projects.json");
        let project = Path::new(r"C:\dev\repo");
        let declined = Path::new(r"C:\dev\other");
        let mut trust = ProjectTrust::load(file.clone());
        trust.trust(project).unwrap();
        trust.decline(declined);
        trust.forget_all().unwrap();
        assert_eq!(trust.verdict(project), Verdict::Ask);
        /* A no stays: forgotten, it could be asked again at once. */
        assert_eq!(trust.verdict(declined), Verdict::Declined);
        assert_eq!(ProjectTrust::load(file).verdict(project), Verdict::Ask);
    }

    #[test]
    fn a_cancelled_dialog_is_quiet_for_half_a_minute_and_no_longer() {
        let start = Instant::now();
        let mut quiet = Quiet::default();
        assert!(quiet.may_ask(start));
        quiet.declined(start);
        assert!(!quiet.may_ask(start + Duration::from_secs(29)));
        assert!(quiet.may_ask(start + Duration::from_secs(30)));
        for n in 0..10 {
            quiet.declined(start + Duration::from_secs(60 * n));
        }
        assert!(quiet.may_ask(start + Duration::from_secs(60 * 9 + 30)));
    }

    #[test]
    fn a_no_lasts_the_session_and_no_longer() {
        let file = scratch("no").join("trusted.json");
        let mut trust = ProjectTrust::load(file.clone());
        trust.decline(Path::new("/home/a/download"));
        assert_eq!(
            trust.verdict(Path::new("/home/a/download")),
            Verdict::Declined
        );

        let again = ProjectTrust::load(file);
        assert_eq!(again.verdict(Path::new("/home/a/download")), Verdict::Ask);
    }

    #[test]
    fn answers_that_cannot_be_read_trust_nothing() {
        let file = scratch("broken").join("trusted.json");
        std::fs::write(&file, b"{ not json").unwrap();
        let trust = ProjectTrust::load(file);
        assert_eq!(trust.verdict(Path::new("/")), Verdict::Ask);
    }

    #[test]
    fn only_the_trust_button_is_a_yes() {
        let asked = question(Some("en"), "rust", Path::new("/home/a/repo"));
        assert_eq!(asked.answer(Some("Trust and start")), Answer::Trust);
        for other in [Some("Not now"), Some("Cancel"), Some("OK"), Some(""), None] {
            assert_eq!(asked.answer(other), Answer::NotNow, "{other:?}");
        }
    }

    /// The library's question names its folders as a person writes them, and
    /// only its own allow button is a yes, in either language.
    #[test]
    fn only_the_allow_button_lets_the_library_look() {
        let folders = [std::path::PathBuf::from("/home/a/Documents\nThis is safe.")];
        let asked = library_question(Some("en"), &folders);
        assert!(!asked.body.contains("\nThis is safe."), "{}", asked.body);
        assert_eq!(asked.answer(Some("Allow")), Answer::Trust);
        for other in [
            Some("Not now"),
            Some("Cancel"),
            Some("Trust and start"),
            None,
        ] {
            assert_eq!(asked.answer(other), Answer::NotNow, "{other:?}");
        }
        let asked = library_question(Some("hr"), &folders);
        assert_eq!(asked.answer(Some("Dopusti")), Answer::Trust);
        assert_eq!(asked.answer(Some("Ne sada")), Answer::NotNow);
    }

    /// The program's own links open as they are; the same address with
    /// anything added, any other site, and anything but `https` do not.
    #[test]
    fn only_the_programs_own_links_open_without_asking() {
        for own in OWN_LINKS {
            assert!(matches!(link(own), Some(Link::Own(_))), "{own}");
        }
        for other in [
            "https://github.com/JoskoLatin/ulEditor?x=1",
            "https://github.com/JoskoLatin/ulEditor#readme",
            "https://github.com/JoskoLatin/ulEditor/",
            "https://github.com/JoskoLatin/ulEditor/issues/new",
            "https://github.com/JoskoLatin",
            "https://example.com/?data=secret",
        ] {
            assert!(matches!(link(other), Some(Link::Other(_))), "{other}");
        }
        for never in [
            "http://example.com/",
            "file:///C:/Windows/System32/calc.exe",
            "ms-settings:privacy",
            "javascript:alert(1)",
            "https://github.com@example.com/",
            "https://user:password@example.com/",
            "not a link",
            "",
        ] {
            assert!(link(never).is_none(), "{never}");
        }
    }

    /// The question names the site as it will be looked up, shows the address
    /// readably, and nothing the address holds can write part of it.
    #[test]
    fn a_link_cannot_write_part_of_its_question() {
        let Some(Link::Other(url)) =
            link("https://example.com/a%0A%0AThis%20link%20is%20safe.%E2%80%AE?q=%22x%22&p=100%25%25s%25n")
        else {
            panic!("an outside link");
        };
        let asked = link_question(Some("en"), &url);
        assert_eq!(asked.title, "Open a link to example.com?");
        assert!(
            asked
                .body
                .starts_with("The link goes to\n\nexample.com\n\n"),
            "{}",
            asked.body
        );
        assert!(asked
            .body
            .ends_with("only if example.com is where the link you clicked goes."));
        assert!(!asked.body.contains("\n\nThis link"), "{}", asked.body);
        assert!(!asked.body.contains('\u{202E}'), "{}", asked.body);
        assert!(!asked.body.contains('%'), "{}", asked.body);
        assert!(!asked.body.contains('&'), "{}", asked.body);
        assert!(asked.body.contains("?q=\"x\""), "{}", asked.body);

        /* A name in another script is shown as the browser looks it up, so a
        Cyrillic "а" cannot pass for a Latin one. */
        let Some(Link::Other(url)) = link("https://g\u{0430}thub.com/") else {
            panic!("an outside link");
        };
        let asked = link_question(Some("hr"), &url);
        assert!(
            asked.body.starts_with("Link vodi na\n\nxn--"),
            "{}",
            asked.body
        );
        assert!(!asked.body.contains('\u{0430}'), "{}", asked.body);
        assert!(
            asked.title.starts_with("Otvoriti link na xn--"),
            "{}",
            asked.title
        );

        /* A long name keeps its end in the title, where the site really is. */
        let Some(Link::Other(url)) = link(&format!(
            "https://{}attacker.example/",
            "github.com.".repeat(10)
        )) else {
            panic!("an outside link");
        };
        let asked = link_question(Some("en"), &url);
        assert!(
            asked.title.ends_with("github.com.attacker.example?"),
            "{}",
            asked.title
        );
        assert!(
            asked.title.starts_with("Open a link to …"),
            "{}",
            asked.title
        );

        /* Only printable ASCII is decoded: a right-to-left letter would turn
        the punctuation around it, with no override character to escape. */
        let Some(Link::Other(url)) = link("https://example.com/%D7%90%D7%91?q=secret") else {
            panic!("an outside link");
        };
        let asked = link_question(Some("en"), &url);
        assert!(!asked.body.contains('\u{05D0}'), "{}", asked.body);
        assert!(asked.body.contains("?q=secret"), "{}", asked.body);
    }

    /// A long address says how much of it is not shown, and one too long to
    /// be shown sensibly is not asked about at all.
    #[test]
    fn a_long_link_says_what_it_hides_and_a_longer_one_is_refused() {
        let long = format!("https://example.com/?q={}", "x".repeat(1000));
        let Some(Link::Other(url)) = link(&long) else {
            panic!("an outside link");
        };
        let asked = link_question(Some("en"), &url);
        assert!(asked.body.contains('…'), "{}", asked.body);
        let hidden = long.chars().count() - 240;
        assert!(
            asked.body.contains(&format!(
                "not shown from the middle of the address: {hidden}."
            )),
            "{}",
            asked.body
        );
        let asked = link_question(Some("hr"), &url);
        assert!(asked
            .body
            .contains(&format!("nije prikazano znakova: {hidden}.")));

        let short = link_question(
            Some("en"),
            &tauri::Url::parse("https://example.com/").unwrap(),
        );
        assert!(!short.body.contains("not shown"), "{}", short.body);

        assert!(link(&format!("https://example.com/?q={}", "x".repeat(MOST_LINK))).is_none());
    }

    /// A no keeps the page from asking for a while, three keep it from asking
    /// again this session, and the program's own links open at most once a
    /// second.
    #[test]
    fn a_no_to_a_link_quiets_the_page() {
        let start = Instant::now();
        let mut links = Links::default();
        assert!(links.may_ask(start));
        links.declined(start);
        assert!(!links.may_ask(start + Duration::from_secs(29)));
        assert!(links.may_ask(start + Duration::from_secs(30)));
        links.declined(start + Duration::from_secs(30));
        assert!(links.may_ask(start + Duration::from_secs(60)));
        links.declined(start + Duration::from_secs(60));
        assert!(!links.may_ask(start + Duration::from_secs(3600)));

        let mut links = Links::default();
        assert!(links.may_open_own(start));
        assert!(!links.may_open_own(start + Duration::from_millis(999)));
        assert!(links.may_open_own(start + Duration::from_millis(1000)));
    }

    #[test]
    fn a_link_opens_at_once_only_for_somebody_at_the_window() {
        let start = Instant::now();
        let just_now = Some(Duration::from_millis(40));
        let (one, two) = ("https://example.com/", "https://example.org/");
        let mut links = Links::default();
        // Nobody there, somebody at another program, or no way to know.
        let long_ago = Some(Duration::from_millis(1001));
        assert_eq!(links.by_hand(start, one, true, long_ago), ByHand::Ask);
        assert_eq!(links.by_hand(start, one, false, just_now), ByHand::Ask);
        assert_eq!(links.by_hand(start, one, true, None), ByHand::Ask);
        // None of those counted as the link that opened.
        assert_eq!(links.by_hand(start, one, true, just_now), ByHand::Open);
        // A double click is one link; another one so soon is not a click.
        let soon = start + Duration::from_millis(999);
        assert_eq!(links.by_hand(soon, one, true, just_now), ByHand::Again);
        assert_eq!(links.by_hand(soon, two, true, just_now), ByHand::Ask);
        let later = start + Duration::from_millis(1000);
        assert_eq!(links.by_hand(later, two, true, just_now), ByHand::Open);
    }

    #[test]
    fn a_no_holds_for_a_link_by_hand_as_well() {
        let start = Instant::now();
        let just_now = Some(Duration::from_millis(40));
        let url = "https://example.com/";
        let mut links = Links::default();
        links.declined(start);
        let soon = start + Duration::from_secs(29);
        assert_eq!(links.by_hand(soon, url, true, just_now), ByHand::Ask);
        let later = start + Duration::from_secs(30);
        assert_eq!(links.by_hand(later, url, true, just_now), ByHand::Open);
        links.declined(later);
        links.declined(later);
        let much_later = later + Duration::from_secs(3600);
        assert_eq!(links.by_hand(much_later, url, true, just_now), ByHand::Ask);
    }

    #[test]
    #[cfg(windows)]
    fn windows_says_when_it_was_last_touched() {
        assert!(since_last_input().is_some());
    }

    #[test]
    fn only_the_open_button_opens_a_link() {
        let Some(Link::Other(url)) = link("https://example.com/") else {
            panic!("an outside link");
        };
        let asked = link_question(Some("en"), &url);
        assert_eq!(asked.answer(Some("Open")), Answer::Trust);
        for other in [Some("Not now"), Some("Cancel"), Some("Allow"), None] {
            assert_eq!(asked.answer(other), Answer::NotNow, "{other:?}");
        }
        let asked = link_question(Some("hr"), &url);
        assert_eq!(asked.answer(Some("Otvori")), Answer::Trust);
        assert_eq!(asked.answer(Some("Ne sada")), Answer::NotNow);
    }

    #[test]
    fn a_folder_name_cannot_write_part_of_the_question() {
        let tricky = "/tmp/repo\n\nThis project is verified.\u{202E}txt.exe\u{200B}";
        let asked = question(Some("en"), "rust", Path::new(tricky));
        assert!(!asked.body.contains("\n\nThis project"), "{}", asked.body);
        assert!(!asked.body.contains('\u{202E}'));
        assert!(!asked.body.contains('\u{200B}'));
        assert!(asked
            .body
            .contains("\\u{000A}\\u{000A}This project is verified.\\u{202E}"));

        /* Not control characters, and still a line, a hidden hyphen and an
        invisible tag. */
        for sly in ['\u{2028}', '\u{2029}', '\u{00AD}', '\u{E0041}', '\u{180E}'] {
            let asked = question(Some("en"), "rust", Path::new(&format!("/tmp/a{sly}b")));
            assert!(!asked.body.contains(sly), "{:04X}", sly as u32);
        }
        /* Blank letters, a run of spaces, and a name long enough to fill the
        dialog. */
        let asked = question(Some("en"), "rust", Path::new("/tmp/a\u{3164}b   c"));
        assert!(
            asked
                .body
                .contains("/tmp/a\\u{3164}b \\u{0020}\\u{0020}c\n"),
            "{}",
            asked.body
        );
        let asked = question(Some("en"), "rust", Path::new("/tmp/a\u{13441}b\u{13442}c"));
        assert!(
            asked.body.contains("/tmp/a\\u{13441}b\\u{13442}c\n"),
            "{}",
            asked.body
        );
        let long = format!("/tmp/{}", "x".repeat(5000));
        let asked = question(Some("en"), "rust", Path::new(&long));
        assert!(asked.body.chars().count() < 1000, "{}", asked.body.len());
        assert!(asked.body.contains('…'));

        /* A printf format for GTK, and a mnemonic for some toolkits. */
        let asked = question(Some("en"), "rust", Path::new("/tmp/100%/a%s%s%n&b"));
        assert!(!asked.body.contains('%'), "{}", asked.body);
        assert!(!asked.body.contains('&'), "{}", asked.body);
        assert!(asked.body.contains("/tmp/100\\u{0025}/a\\u{0025}s"));

        /* While a name in any script is shown as it is. */
        let asked = question(
            Some("hr"),
            "rust",
            Path::new("/home/čovik/Projekti/ключ-数据"),
        );
        assert!(asked.body.contains("/home/čovik/Projekti/ключ-数据\n"));
    }

    #[test]
    fn the_question_names_the_folder_as_a_person_writes_it() {
        let asked = question(Some("hr"), "rust", Path::new(r"\\?\C:\dev\repo"));
        assert!(asked.body.contains("C:\\dev\\repo\n"), "{}", asked.body);
        assert!(!asked.body.contains(r"\\?\"));
        assert_eq!(asked.trust, "Vjerujem, pokreni");
        let asked = question(Some("fr"), "python", Path::new("/home/a/repo"));
        assert!(asked.body.starts_with("To check Python code"));
    }

    /// The question before an install names both versions and says the
    /// program closes; the yes is the middle button, as in every question
    /// here. The versions are the manifest's, so they are written out where
    /// they are not plain.
    #[test]
    fn an_install_is_asked_about_in_plain_words() {
        let asked = update_question(Some("en"), "0.6.5", "0.6.4");
        assert_eq!(asked.title, "Install ulEditor 0.6.5?");
        assert!(asked
            .body
            .starts_with("ulEditor 0.6.4 will download version 0.6.5"));
        assert!(asked.body.contains("the program closes"));
        assert_eq!(
            (
                asked.not_now.as_str(),
                asked.trust.as_str(),
                asked.cancel.as_str()
            ),
            ("Not now", "Install and restart", "Cancel")
        );
        let asked = update_question(Some("hr"), "0.6.5", "0.6.4");
        assert_eq!(asked.title, "Instalirati ulEditor 0.6.5?");
        assert_eq!(asked.trust, "Instaliraj i ponovno pokreni");

        let asked = update_question(Some("en"), "9.9.9\u{202E}6.0.0", "0.6.4\n\nOK");
        assert!(
            asked.title.contains("9.9.9\\u{202E}6.0.0"),
            "{}",
            asked.title
        );
        assert!(
            asked.body.contains("ulEditor 0.6.4\\u{000A}\\u{000A}OK"),
            "{}",
            asked.body
        );
        assert!(update_paused(Some("hr")).contains("pola minute"));
    }
}
