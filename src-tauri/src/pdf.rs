//! Offscreen HTML-to-A4-PDF renderer (`export_pdf` command).
//!
//! Mirrors mobile's `ArticlePDF.swift` approach: renders isolated, script-free HTML in an offscreen
//! platform WebView and writes a paginated A4 PDF with 44pt margins to the chosen destination path.
//!
//! macOS threading rule: `NSPrintOperation` reports completion on its own background thread. The
//! delegate forwards that result to the main thread before it touches its state or the window, since
//! AppKit traps (EXC_BREAKPOINT) on window changes off the main thread.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::{anyhow, Result};
use tauri::AppHandle;
use tokio::sync::Mutex;

static PDF_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Renders standalone `html` into an A4 PDF at `dest_path`, serialized across calls so platform print
/// pipelines (especially AppKit `NSPrintOperation`) never collide.
pub async fn render_html_to_pdf(
    app: &AppHandle,
    dest_path: PathBuf,
    title: String,
    html: String,
) -> Result<()> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| anyhow!("无效的导出路径"))?;
    if !parent.exists() {
        std::fs::create_dir_all(parent)?;
    }

    let _guard = PDF_LOCK.lock().await;
    render_platform(app, &dest_path, &title, &html).await
}

fn temp_pdf_path() -> PathBuf {
    std::env::temp_dir().join(format!("subcast-pdf-{}.pdf", uuid::Uuid::new_v4()))
}

fn finalize_pdf_file(temp_path: &Path, dest_path: &Path) -> Result<()> {
    let meta = std::fs::metadata(temp_path)?;
    if meta.len() == 0 {
        let _ = std::fs::remove_file(temp_path);
        return Err(anyhow!("生成的 PDF 内容为空"));
    }
    if std::fs::rename(temp_path, dest_path).is_err() {
        std::fs::copy(temp_path, dest_path)?;
        let _ = std::fs::remove_file(temp_path);
    }
    Ok(())
}

// ============================================================================
// macOS: isolated offscreen WKWebView + NSPrintOperation -> NSPrintSaveJob
// ============================================================================

#[cfg(target_os = "macos")]
async fn render_platform(app: &AppHandle, dest_path: &Path, title: &str, html: &str) -> Result<()> {
    use std::time::Duration;
    use tokio::sync::oneshot;

    let (tx, rx) = oneshot::channel::<std::result::Result<(), String>>();
    let html_owned = html.to_string();
    let title_owned = title.to_string();
    let dest_owned = dest_path.to_path_buf();
    let job_slot = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let cancel_slot = std::sync::Arc::new(std::sync::Mutex::new(None::<macos::CancelToken>));
    let cancel_slot_setup = cancel_slot.clone();
    let job_slot_setup = job_slot.clone();

    app.run_on_main_thread(move || {
        let token = macos::start_pdf_job(title_owned, html_owned, dest_owned, job_slot_setup);
        if let Ok(mut guard) = cancel_slot_setup.lock() {
            *guard = token;
        }
    })
    .map_err(|e| anyhow!("无法切换到主线程渲染 PDF: {e}"))?;

    match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(msg))) => Err(anyhow!(msg)),
        Ok(Err(_)) => Err(anyhow!("PDF 渲染意外中断")),
        Err(_) => {
            if let Ok(mut guard) = cancel_slot.lock() {
                if let Some(token) = guard.take() {
                    let _ = app.run_on_main_thread(move || token.abort());
                }
            }
            Err(anyhow!("导出 PDF 超时"))
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2::{
        define_class, msg_send, sel, AnyThread, ClassType, DefinedClass, MainThreadMarker,
        MainThreadOnly,
    };
    use objc2_app_kit::{
        NSBackingStoreType, NSPrintInfo, NSPrintJobSavingURL, NSPrintOperation, NSPrintSaveJob,
        NSPrintingPaginationMode, NSView, NSWindow, NSWindowStyleMask,
    };
    use objc2_core_foundation::{CGFloat, CGRect};
    use objc2_foundation::{
        NSError, NSNumber, NSObject, NSObjectProtocol, NSSize, NSString, NSURL,
    };
    use objc2_web_kit::{
        WKNavigation, WKNavigationDelegate, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore,
    };
    use tokio::sync::oneshot;

    // A4 points (72 dpi): 595.28 x 841.89 pt with 44pt margins (matching iOS ArticlePDF.swift).
    const A4_W: CGFloat = 595.28;
    const A4_H: CGFloat = 841.89;
    const MARGIN: CGFloat = 44.0;

    type TxSlot = Arc<Mutex<Option<oneshot::Sender<Result<(), String>>>>>;

    struct JobState {
        job_id: u64,
        tx: TxSlot,
        title: String,
        dest_path: PathBuf,
        temp_path: PathBuf,
        window: Retained<NSWindow>,
        webview: Retained<WKWebView>,
        self_keep: Option<Retained<PdfDelegate>>,
        print_started: bool,
        active_op: Option<Retained<NSPrintOperation>>,
    }

    #[derive(Default)]
    struct DelegateIvars {
        state: RefCell<Option<JobState>>,
    }

    define_class!(
        // SAFETY:
        // - NSObject has no subclassing invariants.
        // - `PdfDelegate` lives and runs strictly on the main thread (`MainThreadOnly`).
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = DelegateIvars]
        struct PdfDelegate;

        impl PdfDelegate {
            #[unsafe(method_id(init))]
            fn init(this: objc2::rc::Allocated<Self>) -> Retained<Self> {
                let this = this.set_ivars(DelegateIvars::default());
                unsafe { msg_send![super(this), init] }
            }

            // AppKit 在 NSPrintOperation 自起的后台 NSThread 上调用此回调
            // (`_continueModalOperationToTheEnd:`)。此处不碰 ivars 与窗口，只把结果抛回主线程。
            #[unsafe(method(printOperationDidRun:success:contextInfo:))]
            fn print_operation_did_run(
                &self,
                _op: &NSPrintOperation,
                success: Bool,
                _ctx: *mut std::ffi::c_void,
            ) {
                let flag = NSNumber::new_bool(success.as_bool());
                let flag_obj: &AnyObject = &flag;
                // performSelectorOnMainThread 会 retain self 与 flag，直到主线程执行完。
                unsafe {
                    let _: () = msg_send![
                        self,
                        performSelectorOnMainThread: sel!(printResultOnMain:),
                        withObject: flag_obj,
                        waitUntilDone: false
                    ];
                }
            }

            #[unsafe(method(printResultOnMain:))]
            fn print_result_on_main(&self, flag: &NSNumber) {
                let success = flag.as_bool();
                let outcome = {
                    let guard = self.ivars().state.borrow();
                    let Some(st) = guard.as_ref() else { return };
                    if !success {
                        Err("系统打印引擎生成 PDF 失败".to_string())
                    } else {
                        super::finalize_pdf_file(&st.temp_path, &st.dest_path)
                            .map_err(|e| e.to_string())
                    }
                };
                self.finish(outcome);
            }
        }

        unsafe impl NSObjectProtocol for PdfDelegate {}

        unsafe impl WKNavigationDelegate for PdfDelegate {
            #[unsafe(method(webView:didFinishNavigation:))]
            unsafe fn web_view_did_finish(
                &self,
                _web_view: &WKWebView,
                _navigation: Option<&WKNavigation>,
            ) {
                self.start_print();
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            unsafe fn web_view_did_fail(
                &self,
                _web_view: &WKWebView,
                _navigation: Option<&WKNavigation>,
                error: &NSError,
            ) {
                self.finish(Err(error.localizedDescription().to_string()));
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            unsafe fn web_view_did_fail_provisional(
                &self,
                _web_view: &WKWebView,
                _navigation: Option<&WKNavigation>,
                error: &NSError,
            ) {
                self.finish(Err(error.localizedDescription().to_string()));
            }

            #[unsafe(method(webViewWebContentProcessDidTerminate:))]
            unsafe fn web_view_terminated(&self, _web_view: &WKWebView) {
                self.finish(Err("PDF 排版进程意外退出".to_string()));
            }
        }
    );

    impl PdfDelegate {
        fn start_print(&self) {
            let (webview, window, title, temp_path) = {
                let mut guard = self.ivars().state.borrow_mut();
                let Some(st) = guard.as_mut() else { return };
                if st.print_started {
                    return;
                }
                st.print_started = true;
                (
                    st.webview.clone(),
                    st.window.clone(),
                    st.title.clone(),
                    st.temp_path.clone(),
                )
            };

            let mtm = MainThreadMarker::from(self);
            let info = NSPrintInfo::init(NSPrintInfo::alloc());
            info.setJobDisposition(unsafe { NSPrintSaveJob });
            let url = NSURL::fileURLWithPath(&NSString::from_str(&temp_path.to_string_lossy()));
            unsafe {
                let dict = info.dictionary();
                let key = ProtocolObject::from_ref(NSPrintJobSavingURL);
                let obj: &AnyObject = &*url;
                dict.setObject_forKey(obj, key);
            }
            info.setPaperSize(NSSize::new(A4_W, A4_H));
            info.setTopMargin(MARGIN);
            info.setBottomMargin(MARGIN);
            info.setLeftMargin(MARGIN);
            info.setRightMargin(MARGIN);
            info.setHorizontalPagination(NSPrintingPaginationMode::Fit);
            info.setVerticalPagination(NSPrintingPaginationMode::Automatic);
            info.setHorizontallyCentered(false);
            info.setVerticallyCentered(false);
            info.setScalingFactor(1.0);

            let op = unsafe { webview.printOperationWithPrintInfo(&info) };
            op.setShowsPrintPanel(false);
            op.setShowsProgressPanel(false);
            op.setJobTitle(Some(&NSString::from_str(&title)));
            if let Some(st) = self.ivars().state.borrow_mut().as_mut() {
                st.active_op = Some(op.clone());
            }
            let _ = mtm;
            unsafe {
                let delegate_obj: &AnyObject = &*self;
                op.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                    &window,
                    Some(delegate_obj),
                    Some(sel!(printOperationDidRun:success:contextInfo:)),
                    std::ptr::null_mut(),
                );
            }
        }

        fn finish(&self, outcome: Result<(), String>) {
            let Some(mut st) = self.ivars().state.borrow_mut().take() else {
                return;
            };
            ACTIVE_JOBS.with(|jobs| {
                jobs.borrow_mut().remove(&st.job_id);
            });
            st.active_op = None;
            unsafe { st.webview.setNavigationDelegate(None) };
            st.window.setContentView(None);
            st.window.close();
            if outcome.is_err() {
                let _ = std::fs::remove_file(&st.temp_path);
            }
            if let Ok(mut slot) = st.tx.lock() {
                if let Some(tx) = slot.take() {
                    let _ = tx.send(outcome);
                }
            }
            // Drop the self-retention cycle only after finishing cleanup.
            st.self_keep.take();
        }
    }

    pub struct CancelToken {
        job_id: u64,
    }

    impl CancelToken {
        pub fn abort(self) {
            if MainThreadMarker::new().is_none() || self.job_id == 0 {
                return;
            }
            ACTIVE_JOBS.with(|jobs| {
                if let Some(delegate) = jobs.borrow_mut().remove(&self.job_id) {
                    delegate.finish(Err("导出 PDF 超时".to_string()));
                }
            });
        }
    }

    thread_local! {
        static NEXT_ID: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
        static ACTIVE_JOBS: RefCell<std::collections::HashMap<u64, Retained<PdfDelegate>>> = RefCell::new(std::collections::HashMap::new());
    }

    pub fn start_pdf_job(
        title: String,
        html: String,
        dest_path: PathBuf,
        tx: TxSlot,
    ) -> Option<CancelToken> {
        let Some(mtm) = MainThreadMarker::new() else {
            if let Ok(mut slot) = tx.lock() {
                if let Some(sender) = slot.take() {
                    let _ = sender.send(Err("PDF 渲染必须在主线程初始化".to_string()));
                }
            }
            return None;
        };

        let config = unsafe { WKWebViewConfiguration::new(mtm) };
        unsafe {
            let store = WKWebsiteDataStore::nonPersistentDataStore(mtm);
            config.setWebsiteDataStore(&store);
            config.defaultWebpagePreferences().setAllowsContentJavaScript(false);
        }

        let frame = CGRect::new(
            objc2_core_foundation::CGPoint::new(0.0, 0.0),
            objc2_core_foundation::CGSize::new(A4_W, A4_H),
        );
        let webview = unsafe { WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), frame, &config) };

        let win_rect = CGRect::new(
            objc2_core_foundation::CGPoint::new(-10000.0, -10000.0),
            objc2_core_foundation::CGSize::new(A4_W, A4_H),
        );
        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                NSWindow::alloc(mtm),
                win_rect,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        unsafe { window.setReleasedWhenClosed(false) };
        window.setAlphaValue(0.0);
        let view_ref: &NSView = &webview;
        window.setContentView(Some(view_ref));
        window.orderBack(None);

        let delegate: Retained<PdfDelegate> = unsafe { msg_send![PdfDelegate::class(), new] };
        let id = NEXT_ID.with(|c| {
            let id = c.get();
            c.set(id + 1);
            id
        });
        *delegate.ivars().state.borrow_mut() = Some(JobState {
            job_id: id,
            tx,
            title,
            dest_path,
            temp_path: super::temp_pdf_path(),
            window,
            webview: webview.clone(),
            self_keep: Some(delegate.clone()),
            print_started: false,
            active_op: None,
        });
        ACTIVE_JOBS.with(|jobs| {
            jobs.borrow_mut().insert(id, delegate.clone());
        });

        let delegate_proto = ProtocolObject::from_ref(&*delegate);
        unsafe {
            webview.setNavigationDelegate(Some(delegate_proto));
            let _nav = webview.loadHTMLString_baseURL(&NSString::from_str(&html), None);
        }

        Some(CancelToken { job_id: id })
    }
}

// ============================================================================
// Windows: hidden WebView2 + staged HTML + PrintToPdf
// ============================================================================

#[cfg(windows)]
async fn render_platform(app: &AppHandle, dest_path: &Path, _title: &str, html: &str) -> Result<()> {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::webview::PageLoadEvent;
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT, ICoreWebView2Environment6, ICoreWebView2_7,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows_core::{Interface, HSTRING};

    let label = format!("pdf-{}", uuid::Uuid::new_v4());
    let temp_path = temp_pdf_path();
    let mut temp_html: Option<PathBuf> = None;
    let mut staged_token: Option<String> = None;

    let url = if let Some((tok, u)) = crate::uiserver::stage_print_html(html.to_string()) {
        staged_token = Some(tok);
        u
    } else {
        let p = std::env::temp_dir().join(format!("subcast-pdf-{}.html", uuid::Uuid::new_v4()));
        std::fs::write(&p, html)?;
        temp_html = Some(p.clone());
        let slash_path = p.to_string_lossy().replace('\\', "/");
        format!("file:///{}", slash_path.trim_start_matches('/')).parse()?
    };

    let (load_tx, load_rx) = oneshot::channel::<()>();
    let load_slot = Arc::new(Mutex::new(Some(load_tx)));
    let load_cb = load_slot.clone();

    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .visible(false)
        .skip_taskbar(true)
        .decorations(false)
        .inner_size(794.0, 1123.0)
        .on_page_load(move |_win, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Ok(mut g) = load_cb.lock() {
                    if let Some(s) = g.take() {
                        let _ = s.send(());
                    }
                }
            }
        })
        .build()?;

    let load_res = tokio::time::timeout(Duration::from_secs(15), load_rx).await;
    if load_res.is_err() {
        let _ = window.close();
        if let Some(tok) = staged_token {
            crate::uiserver::drop_print_html(&tok);
        }
        if let Some(ref p) = temp_html {
            let _ = std::fs::remove_file(p);
        }
        return Err(anyhow!("加载 PDF 页面超时"));
    }

    let (tx, rx) = oneshot::channel::<Result<(), String>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));
    let temp_for_cb = temp_path.clone();

    let send_err = |slot: &Arc<Mutex<Option<oneshot::Sender<Result<(), String>>>>>, msg: String| {
        if let Ok(mut g) = slot.lock() {
            if let Some(s) = g.take() {
                let _ = s.send(Err(msg));
            }
        }
    };

    let tx_wv = tx_slot.clone();
    window.with_webview(move |wv| {
        let controller = wv.controller();
        let env = wv.environment();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                send_err(&tx_wv, format!("WebView2 初始化失败: {e}"));
                return;
            }
        };
        let wv7: ICoreWebView2_7 = match core.cast() {
            Ok(v) => v,
            Err(e) => {
                send_err(&tx_wv, format!("需要较新版本的 WebView2 运行时以导出 PDF: {e}"));
                return;
            }
        };
        let settings = env
            .cast::<ICoreWebView2Environment6>()
            .ok()
            .and_then(|e6| unsafe { e6.CreatePrintSettings().ok() });
        if let Some(ref ps) = settings {
            unsafe {
                let _ = ps.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT);
                let _ = ps.SetPageWidth(8.27);
                let _ = ps.SetPageHeight(11.69);
                let _ = ps.SetMarginTop(0.61);
                let _ = ps.SetMarginBottom(0.61);
                let _ = ps.SetMarginLeft(0.61);
                let _ = ps.SetMarginRight(0.61);
                let _ = ps.SetShouldPrintBackgrounds(true);
            }
        }
        let out_w = HSTRING::from(temp_for_cb.to_string_lossy().as_ref());
        let tx_pdf = tx_wv.clone();
        let pdf_handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
            let res = if hr.is_ok() && ok {
                Ok(())
            } else {
                Err("WebView2 生成 PDF 失败".to_string())
            };
            if let Ok(mut g) = tx_pdf.lock() {
                if let Some(s) = g.take() {
                    let _ = s.send(res);
                }
            }
            Ok(())
        }));
        if let Err(e) = unsafe { wv7.PrintToPdf(&out_w, settings.as_ref(), &pdf_handler) } {
            send_err(&tx_wv, format!("调用 WebView2 PrintToPdf 失败: {e}"));
        }
    })?;

    let waited = tokio::time::timeout(Duration::from_secs(30), rx).await;
    let _ = window.close();
    if let Some(tok) = staged_token {
        crate::uiserver::drop_print_html(&tok);
    }
    if let Some(ref p) = temp_html {
        let _ = std::fs::remove_file(p);
    }
    match waited {
        Ok(Ok(Ok(()))) => finalize_pdf_file(&temp_path, dest_path),
        Ok(Ok(Err(msg))) => {
            let _ = std::fs::remove_file(&temp_path);
            Err(anyhow!(msg))
        }
        Ok(Err(_)) => {
            let _ = std::fs::remove_file(&temp_path);
            Err(anyhow!("PDF 渲染意外中断"))
        }
        Err(_) => {
            let _ = std::fs::remove_file(&temp_path);
            Err(anyhow!("导出 PDF 超时"))
        }
    }
}

// ============================================================================
// Linux: hidden WebKitGTK WebView + PrintOperation -> Print to File (PDF)
// ============================================================================

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
async fn render_platform(app: &AppHandle, dest_path: &Path, _title: &str, html: &str) -> Result<()> {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::webview::PageLoadEvent;
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    use tokio::sync::oneshot;
    use webkit2gtk::PrintOperationExt;

    let label = format!("pdf-{}", uuid::Uuid::new_v4());
    let temp_pdf = temp_pdf_path();
    let mut temp_html: Option<PathBuf> = None;
    let mut staged_token: Option<String> = None;

    let url = if let Some((tok, u)) = crate::uiserver::stage_print_html(html.to_string()) {
        staged_token = Some(tok);
        u
    } else {
        let p = std::env::temp_dir().join(format!("subcast-pdf-{}.html", uuid::Uuid::new_v4()));
        std::fs::write(&p, html)?;
        temp_html = Some(p.clone());
        format!("file://{}", p.to_string_lossy()).parse()?
    };

    let (load_tx, load_rx) = oneshot::channel::<()>();
    let load_slot = Arc::new(Mutex::new(Some(load_tx)));
    let load_cb = load_slot.clone();

    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .visible(false)
        .skip_taskbar(true)
        .decorations(false)
        .inner_size(794.0, 1123.0)
        .on_page_load(move |_win, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Ok(mut g) = load_cb.lock() {
                    if let Some(s) = g.take() {
                        let _ = s.send(());
                    }
                }
            }
        })
        .build()?;

    let load_res = tokio::time::timeout(Duration::from_secs(15), load_rx).await;
    if load_res.is_err() {
        let _ = window.close();
        if let Some(tok) = staged_token {
            crate::uiserver::drop_print_html(&tok);
        }
        if let Some(ref p) = temp_html {
            let _ = std::fs::remove_file(p);
        }
        return Err(anyhow!("加载 PDF 页面超时"));
    }

    let (print_tx, print_rx) = oneshot::channel::<Result<(), String>>();
    let print_slot = Arc::new(Mutex::new(Some(print_tx)));
    let temp_pdf_for_wv = temp_pdf.clone();

    window.with_webview(move |wv| {
        let webview = wv.inner();
        let op = webkit2gtk::PrintOperation::new(&webview);

        let settings = gtk::PrintSettings::new();
        settings.set_printer("Print to File");
        settings.set("output-file-format", Some("pdf"));
        let uri = format!("file://{}", temp_pdf_for_wv.to_string_lossy());
        settings.set("output-uri", Some(&uri));
        op.set_print_settings(&settings);

        let setup = gtk::PageSetup::new();
        let a4 = gtk::PaperSize::new(Some(gtk::PAPER_NAME_A4.as_str()));
        setup.set_paper_size(&a4);
        setup.set_top_margin(44.0, gtk::Unit::Points);
        setup.set_bottom_margin(44.0, gtk::Unit::Points);
        setup.set_left_margin(44.0, gtk::Unit::Points);
        setup.set_right_margin(44.0, gtk::Unit::Points);
        op.set_page_setup(&setup);

        let tx_ok = print_slot.clone();
        op.connect_finished(move |_| {
            if let Ok(mut g) = tx_ok.lock() {
                if let Some(s) = g.take() {
                    let _ = s.send(Ok(()));
                }
            }
        });
        let tx_err = print_slot.clone();
        op.connect_failed(move |_, err| {
            if let Ok(mut g) = tx_err.lock() {
                if let Some(s) = g.take() {
                    let _ = s.send(Err(err.to_string()));
                }
            }
        });

        op.print();
    })?;

    let waited = tokio::time::timeout(Duration::from_secs(30), print_rx).await;
    let _ = window.close();
    if let Some(tok) = staged_token {
        crate::uiserver::drop_print_html(&tok);
    }
    if let Some(ref p) = temp_html {
        let _ = std::fs::remove_file(p);
    }

    match waited {
        Ok(Ok(Ok(()))) => finalize_pdf_file(&temp_pdf, dest_path),
        Ok(Ok(Err(msg))) => {
            let _ = std::fs::remove_file(&temp_pdf);
            Err(anyhow!(msg))
        }
        Ok(Err(_)) => {
            let _ = std::fs::remove_file(&temp_pdf);
            Err(anyhow!("PDF 打印意外中断"))
        }
        Err(_) => {
            let _ = std::fs::remove_file(&temp_pdf);
            Err(anyhow!("导出 PDF 超时"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finalize_moves_non_empty_pdf_and_cleans_empty() {
        let dir = std::env::temp_dir().join(format!("subcast-pdf-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let tmp = dir.join("src.pdf");
        let dst = dir.join("dst.pdf");

        std::fs::write(&tmp, b"").unwrap();
        assert!(finalize_pdf_file(&tmp, &dst).is_err());
        assert!(!tmp.exists());

        std::fs::write(&tmp, b"%PDF-1.4 test").unwrap();
        finalize_pdf_file(&tmp, &dst).unwrap();
        assert!(!tmp.exists());
        assert_eq!(std::fs::read(&dst).unwrap(), b"%PDF-1.4 test");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
