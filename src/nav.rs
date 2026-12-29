//! Which page may be in the web view and talk to the host. The host reads and writes files for
//! whoever it listens to, so that is the app's own page and nothing else.

pub const APP_URL: &str = "http://emde.localhost/";

/// Decides both where the web view may navigate and whose messages are handled.
pub fn is_app_page(url: &str) -> bool {
    url.strip_prefix(APP_URL)
        .is_some_and(|rest| matches!(rest.split('#').next(), Some("" | "index.html")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_page_is_allowed() {
        for yes in [APP_URL, "http://emde.localhost/index.html", "http://emde.localhost/#part"] {
            assert!(is_app_page(yes), "{yes}");
        }
    }

    #[test]
    fn everything_else_is_blocked() {
        for no in [
            "",
            "about:blank",
            "http://example.com/",
            "https://emde.localhost/",
            "http://emde.localhost.example.com/",
            "http://emde.localhost@example.com/",
            "http://emde.localhost:8080/",
            "http://example.com/#http://emde.localhost/",
            "http://emde.localhost/file/C%3A%5Cpicture.svg",
            "http://emde.localhost/licenses.txt",
            "http://emde.localhost/index.html.bak",
            "file:///C:/page.html",
            "data:text/html,hello",
            "mailto:a@example.com",
        ] {
            assert!(!is_app_page(no), "{no}");
        }
    }
}
