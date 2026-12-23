// File helpers shared by the viewer and the `mdown` launcher (which includes this by path).

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Replaces `path` with `bytes` without ever leaving it half-written: the data goes to a
/// temporary file in the same folder, which is then renamed over the original. A crash or a
/// full disk mid-save leaves the old file intact.
///
/// Falls back to writing in place where a rename would change more than the contents (the file
/// has other hard links) or isn't possible (Windows refuses to replace a file some other program
/// holds open). A read-only file is refused, as a plain write would be.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_with(path, bytes, |file| file.write_all(bytes))
}

/// `fill` puts `bytes` in the temporary file; tests pass one that fails.
fn write_with(path: &Path, bytes: &[u8], fill: impl FnOnce(&mut fs::File) -> io::Result<()>) -> io::Result<()> {
    // Write through a symlink to its target rather than replacing the link with a file.
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let existing = fs::metadata(&target).ok();
    if let Some(meta) = &existing {
        if meta.permissions().readonly() {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "the file is read-only"));
        }
        if has_other_links(&target, meta) {
            return fs::write(&target, bytes);
        }
    }

    let tmp = temp_name(&target);
    let mut filled = false;
    let staged = (|| {
        let mut file = fs::File::create(&tmp)?;
        fill(&mut file)?;
        filled = true;
        if let Some(meta) = &existing {
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        file.sync_all()?;
        drop(file);
        if existing.is_some() { replace(&tmp, &target) } else { fs::rename(&tmp, &target) }
    })();
    let Err(e) = staged else { return Ok(()) };
    let created = tmp.exists();
    let _ = fs::remove_file(&tmp);
    // Writing in place empties the file first, so when the disk can't take the new contents that
    // would lose the old ones as well.
    if (created && !filled) || out_of_space(&e) {
        return Err(e);
    }
    // Could be a folder we may not create files in, or a locked target on Windows; a plain write
    // is what mdown always did, so it is the floor, not a new risk.
    fs::write(&target, bytes)
}

fn out_of_space(e: &io::Error) -> bool {
    matches!(e.kind(), io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded | io::ErrorKind::FileTooLarge)
}

#[cfg(unix)]
fn has_other_links(_: &Path, meta: &fs::Metadata) -> bool {
    std::os::unix::fs::MetadataExt::nlink(meta) > 1
}

#[cfg(windows)]
fn has_other_links(path: &Path, _: &fs::Metadata) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let Ok(file) = fs::File::open(path) else { return false };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is open for the whole call and `info` is a valid place for the result.
    unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) != 0 && info.nNumberOfLinks > 1 }
}

/// Moves `tmp` over the existing `target`.
#[cfg(not(windows))]
fn replace(tmp: &Path, target: &Path) -> io::Result<()> {
    fs::rename(tmp, target)
}

/// Moves `tmp` over the existing `target`. A plain rename on Windows would leave the file with the
/// temporary one's access rights, creation time and no alternate streams; ReplaceFile keeps them.
#[cfg(windows)]
fn replace(tmp: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    let (to, from) = (wide(target), wide(tmp));
    // SAFETY: both paths are NUL-terminated and outlive the call; the other pointers may be null.
    if unsafe { ReplaceFileW(to.as_ptr(), from.as_ptr(), std::ptr::null(), 0, std::ptr::null(), std::ptr::null()) } != 0 {
        return Ok(());
    }
    let e = io::Error::last_os_error();
    // One way it fails is after the old file is already gone; the new one can simply take its place.
    if target.exists() { Err(e) } else { fs::rename(tmp, target) }
}

/// Windows canonicalize yields `\\?\C:\...` and `\\?\UNC\server\...`, which look ugly and trip up
/// Explorer, the registry and child processes. Other paths come back unchanged.
pub fn plain_path(p: PathBuf) -> PathBuf {
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) => match rest.strip_prefix(r"UNC\") {
            Some(share) => PathBuf::from(format!(r"\\{share}")),
            None => PathBuf::from(rest),
        },
        None => p,
    }
}

/// `notes.md` becomes `.notes.md.mdown-<pid>.tmp` next to it: hidden on macOS and Linux, and a
/// different name, so the file watcher (which filters by name) ignores it.
fn temp_name(target: &Path) -> PathBuf {
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    target.with_file_name(format!(".{name}.mdown-{}.tmp", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_contents_and_leaves_no_temp_file() {
        let dir = std::env::temp_dir().join(format!("mdown-fsutil-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("doc.md");
        fs::write(&file, "old contents that are longer").unwrap();
        write_atomic(&file, b"new").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"new");
        // A file that doesn't exist yet is created.
        write_atomic(&dir.join("fresh.md"), b"x").unwrap();
        let mut names: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names, ["doc.md", "fresh.md"]);

        let mut perms = fs::metadata(&file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&file, perms.clone()).unwrap();
        assert_eq!(write_atomic(&file, b"nope").unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&file).unwrap(), b"new");
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&file, perms).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_full_disk_leaves_the_old_contents() {
        let dir = std::env::temp_dir().join(format!("mdown-fsutil-full-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("doc.md");
        fs::write(&file, "old").unwrap();
        let failed = write_with(&file, b"new", |f| {
            f.write_all(b"n")?;
            Err(io::ErrorKind::StorageFull.into())
        });
        assert_eq!(failed.unwrap_err().kind(), io::ErrorKind::StorageFull);
        assert_eq!(fs::read(&file).unwrap(), b"old");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        #[cfg(windows)]
        assert!(out_of_space(&io::Error::from_raw_os_error(112))); // ERROR_DISK_FULL
        #[cfg(unix)]
        assert!(out_of_space(&io::Error::from_raw_os_error(28))); // ENOSPC
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn hard_links_stay_linked() {
        let dir = std::env::temp_dir().join(format!("mdown-fsutil-hard-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.md"), dir.join("b.md"));
        fs::write(&a, "old").unwrap();
        fs::hard_link(&a, &b).unwrap();
        write_atomic(&a, b"new").unwrap();
        assert_eq!(fs::read(&b).unwrap(), b"new");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn keeps_what_windows_stores_beside_the_contents() {
        let dir = std::env::temp_dir().join(format!("mdown-fsutil-meta-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("doc.md");
        fs::write(&file, "old").unwrap();
        fs::write(dir.join("doc.md:note"), "stream").unwrap();
        let created = fs::metadata(&file).unwrap().created().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_atomic(&file, b"new").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"new");
        assert_eq!(fs::read(dir.join("doc.md:note")).unwrap(), b"stream");
        assert_eq!(fs::metadata(&file).unwrap().created().unwrap(), created);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn plain_paths() {
        let plain = |s: &str| plain_path(PathBuf::from(s)).to_str().unwrap().to_owned();
        assert_eq!(plain(r"\\?\C:\a\b.md"), r"C:\a\b.md");
        assert_eq!(plain(r"\\?\UNC\server\share\b.md"), r"\\server\share\b.md");
        assert_eq!(plain("/home/a/b.md"), "/home/a/b.md");
    }

    #[cfg(unix)]
    #[test]
    fn keeps_symlinks_and_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("mdown-fsutil-link-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let real = dir.join("real.md");
        fs::write(&real, "old").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o640)).unwrap();
        let link = dir.join("link.md");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_atomic(&link, b"new").unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&real).unwrap(), b"new");
        assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o640);
        fs::remove_dir_all(&dir).unwrap();
    }
}
