use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use kitman_desktop::api::{ApiError, HttpApi, InboxItem, KitmanApi, Subject};
use kitman_desktop::app::{answer_question, open_questions};
use kitman_desktop::config::{kitman_config_dir, load_connection, web_url};
use kitman_desktop::demo;
use kitman_desktop::inbox::{chosen_push_events, Alert};
use kitman_desktop::notify::{show_problem, Notifier, OsNotifier};
use kitman_desktop::session::CliSession;
use kitman_desktop::tray::Status;
use kitman_desktop::ui::{NoShell, Request, Shell, Ui};
use kitman_desktop::view::{view, SIZE};
use rune::{AppHandle, AppSpec};

const POLL_EVERY: Duration = Duration::from_secs(15);

fn open_in_browser(url: &str) {
    #[cfg(target_os = "linux")]
    let opener = std::process::Command::new("xdg-open").arg(url).spawn();
    #[cfg(target_os = "macos")]
    let opener = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let opener = std::process::Command::new("explorer").arg(url).spawn();
    match opener {
        // Waited for, so the opener does not stay behind as a zombie while the app runs.
        Ok(mut child) => drop(std::thread::spawn(move || child.wait())),
        Err(error) => eprintln!("kitman-desktop: could not open {url}: {error}"),
    }
}

/// The tray and its menu, whose first line says what the badge counts or what went wrong. tray-icon wants its
/// platform's event loop on the thread that owns the tray: GTK's on Linux, which runs on a thread of its own, and
/// the main thread's elsewhere, which Rune runs.
mod tray_host {
    use std::cell::RefCell;
    use std::sync::Mutex;

    use kitman_desktop::tray::Status;
    use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{TrayIcon, TrayIconBuilder};

    struct Tray {
        icon: TrayIcon,
        status: MenuItem,
    }

    thread_local! {
        static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
    }

    /// The newest status, which `build` shows, since one sent before the tray exists finds no tray.
    static LATEST: Mutex<Option<Status>> = Mutex::new(None);

    fn remember(status: &Status) {
        *LATEST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(status.clone());
    }

    pub enum Pick {
        Open,
        Quit,
    }

    fn build(on_pick: impl Fn(Pick) + Send + Sync + 'static) {
        let first = Status::Count(0);
        let status = MenuItem::new(first.text(), false, None);
        let open = MenuItem::new("Open Kitman", true, None);
        let quit = MenuItem::new("Quit Kitman", true, None);
        let (open_id, quit_id) = (open.id().clone(), quit.id().clone());
        MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
            if event.id == open_id {
                on_pick(Pick::Open);
            } else if event.id == quit_id {
                on_pick(Pick::Quit);
            }
        }));
        // Linux trays may not show an icon without a menu.
        let built = Menu::with_items(&[&status, &PredefinedMenuItem::separator(), &open, &quit])
            .map_err(|error| error.to_string())
            .and_then(|menu| {
                TrayIconBuilder::new()
                    .with_icon(first.icon())
                    .with_tooltip(first.text())
                    .with_menu(Box::new(menu))
                    .build()
                    .map_err(|error| error.to_string())
            });
        match built {
            Ok(icon) => TRAY.with(|tray| *tray.borrow_mut() = Some(Tray { icon, status })),
            Err(error) => eprintln!("kitman-desktop: no tray icon: {error}"),
        }
        let latest = LATEST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        if let Some(latest) = latest {
            show_here(&latest);
        }
    }

    fn show_here(status: &Status) {
        TRAY.with(|tray| {
            if let Some(tray) = tray.borrow().as_ref() {
                let _ = tray.icon.set_icon(Some(status.icon()));
                let _ = tray.icon.set_tooltip(Some(status.text()));
                tray.status.set_text(status.text());
            }
        });
    }

    #[cfg(target_os = "linux")]
    pub fn start(on_pick: impl Fn(Pick) + Send + Sync + 'static) {
        std::thread::spawn(move || {
            // Owned from here, `invoke` queues to this thread rather than running on the caller's.
            let context = gtk::glib::MainContext::default();
            let _owned = context.acquire();
            if let Err(error) = gtk::init() {
                eprintln!("kitman-desktop: no tray icon, GTK did not start: {error}");
                return;
            }
            build(on_pick);
            gtk::main();
        });
    }

    #[cfg(target_os = "linux")]
    pub fn show(status: Status) {
        remember(&status);
        gtk::glib::MainContext::default().invoke(move || show_here(&status));
    }

    /// Call on the main thread, with Rune's event loop running.
    #[cfg(not(target_os = "linux"))]
    pub fn start(on_pick: impl Fn(Pick) + Send + Sync + 'static) {
        build(on_pick);
    }

    /// Call on the main thread.
    #[cfg(not(target_os = "linux"))]
    pub fn show(status: Status) {
        remember(&status);
        show_here(&status);
    }
}

/// The window's way out: API calls on their own threads, whose answers come back as updates on the UI thread,
/// plus the tray, notifications and the browser.
struct AppShell {
    api: HttpApi,
    handle: AppHandle<Ui>,
}

impl AppShell {
    /// Runs `work` off the UI thread and hands its result to `then` on it.
    fn off_thread<T: Send + 'static>(
        &self,
        work: impl FnOnce(&HttpApi) -> T + Send + 'static,
        then: impl FnOnce(&mut Ui, T) + Send + 'static,
    ) {
        let (api, handle) = (self.api.clone(), self.handle.clone());
        std::thread::spawn(move || {
            let result = work(&api);
            handle.update(move |ui, _| then(ui, result));
        });
    }
}

impl Shell for AppShell {
    fn request(&self, request: Request) {
        match request {
            Request::MarkRead(subject) => self.off_thread(
                move |api| {
                    api.mark_read(std::slice::from_ref(&subject))
                        .err()
                        .map(|error| (subject, error))
                },
                |ui, failed| {
                    if let Some((subject, error)) = failed {
                        eprintln!("kitman-desktop: could not mark the item read: {error}");
                        ui.read_failed(&subject);
                    }
                },
            ),
            Request::LoadRun { run_id } => self.off_thread(
                move |api| {
                    let loaded = api
                        .run_overview(&run_id)
                        .and_then(|overview| Ok((overview, open_questions(api, &run_id)?)));
                    (run_id, loaded)
                },
                |ui, (run_id, loaded)| ui.run_loaded(&run_id, loaded),
            ),
            Request::Answer {
                question,
                value,
                attempt,
            } => self.off_thread(
                move |api| {
                    let answered = answer_question(api, &question, &value, &attempt);
                    (question, answered)
                },
                |ui, (question, answered)| ui.answered(&question, answered),
            ),
            Request::Finish(subject) => self.off_thread(
                move |api| {
                    let finished = api.mark_done(std::slice::from_ref(&subject)).map(drop);
                    (subject, finished)
                },
                |ui, (subject, finished)| ui.finished(&subject, finished),
            ),
            Request::OpenUrl(url) => open_in_browser(&url),
        }
    }

    fn status(&self, status: &Status) {
        tray_host::show(status.clone());
    }

    fn alert(&self, alert: &Alert) {
        let handle = self.handle.clone();
        OsNotifier.show(
            alert,
            Box::new(move |subject: Subject| {
                handle.open();
                handle.update(move |ui, _| ui.select(&subject));
            }),
        );
    }

    fn problem(&self, problem: &str) {
        show_problem(problem);
    }
}

fn poll(api: &HttpApi) -> Result<(Vec<InboxItem>, HashSet<String>), ApiError> {
    Ok((api.inbox()?, chosen_push_events(&api.push_devices()?)))
}

fn exit_with(error: impl std::fmt::Display) -> ! {
    eprintln!("kitman-desktop: {error}");
    std::process::exit(1);
}

fn spec() -> AppSpec<Ui> {
    AppSpec {
        min_size: Some((640.0, 420.0)),
        ..AppSpec::new("Kitman", SIZE, || Ui::new("", Box::new(NoShell)), view)
    }
}

fn main() {
    // A scripted or offscreen run shows the demo scenes, with no Kitman, tray or poller behind them.
    if rune::is_headless() {
        rune::run(AppSpec {
            scenes: demo::SCENES,
            ..spec()
        });
        return;
    }

    let dir = kitman_config_dir().unwrap_or_else(|| exit_with("HOME is not set"));
    let connection =
        load_connection(&dir, std::env::var("KITMAN_API_URL").ok()).unwrap_or_else(|error| exit_with(error));
    let web_url =
        web_url(&connection.api_url, std::env::var("KITMAN_WEB_URL").ok()).unwrap_or_else(|error| exit_with(error));
    let cli = std::env::var_os("KITMAN_CLI").unwrap_or_else(|| "kitman".into());
    let api = HttpApi::new(connection.clone(), Arc::new(CliSession::new(&connection, cli)));

    // Closing the window leaves the app in the tray, which opens it again.
    let app = rune::App::new(spec()).keep_running();
    let handle = app.handle();
    let shell = AppShell {
        api: api.clone(),
        handle: handle.clone(),
    };
    let app = app.init(move || Ui::new(web_url, Box::new(shell)));

    let tray = handle.clone();
    handle.update(move |_, _| {
        tray_host::start(move |pick| match pick {
            tray_host::Pick::Open => tray.open(),
            tray_host::Pick::Quit => tray.quit(),
        })
    });

    let poller = handle.clone();
    std::thread::spawn(move || loop {
        let polled = poll(&api);
        if let Err(error) = &polled {
            eprintln!("kitman-desktop: could not read the Inbox: {error}");
        }
        poller.update(move |ui, _| ui.polled(polled));
        std::thread::sleep(POLL_EVERY);
    });

    if let Err(error) = app.try_run() {
        exit_with(error);
    }
}
