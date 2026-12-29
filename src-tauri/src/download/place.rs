//! The folder of this device a download is written into.

use std::fs::File;
use std::io;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::names::Rules;

/// Paths are relative to the chosen folder, with `/` between names that `names::is_refused` let through.
pub trait Place: Send + Sync {
    /// `None` when the system does not tell.
    fn free(&self) -> io::Result<Option<u64>>;
    /// Fails when nothing can be written there.
    fn rules(&self) -> io::Result<Rules>;
    fn exists(&self, path: &str) -> io::Result<bool>;
    /// Fails with `AlreadyExists` when anything has the name.
    fn make_folder(&self, path: &str) -> io::Result<()>;
    /// As `make_folder`, an empty file.
    fn make_file(&self, path: &str) -> io::Result<()>;
    /// Opens a file for writing at its end, made when it is missing. `keep`: with what it has.
    fn open(&self, path: &str, keep: bool) -> io::Result<File>;
    fn set_folder_time(&self, path: &str, time: SystemTime) -> io::Result<()>;
    /// Gives an item of the chosen folder its other name. Fails with `AlreadyExists` when anything has that.
    fn rename(&self, from: &str, to: &str) -> io::Result<()>;
    /// Removes a file, or a folder with all it holds; one that is not there is no failure.
    fn remove(&self, path: &str) -> io::Result<()>;
}

pub fn time(seconds: i64) -> SystemTime {
    let distance = Duration::from_secs(seconds.unsigned_abs());
    if seconds < 0 { UNIX_EPOCH - distance } else { UNIX_EPOCH + distance }
}

/// A folder this process reaches by its path.
#[cfg(not(target_os = "android"))]
pub use folder::Folder;

#[cfg(not(target_os = "android"))]
mod folder {
    use super::*;
    use std::fs::OpenOptions;
    use std::path::{Path, PathBuf};

    /// Removing is tried again: on Windows something else (a virus scanner, the indexer) may hold a file for a moment.
    const REMOVE_TRIES: u64 = 5;

    pub struct Folder(PathBuf);

    impl Folder {
        pub fn new(path: &Path) -> io::Result<Self> {
            // On Windows this is the `\\?\` form, which has no limit of 260 characters.
            Ok(Self(path.canonicalize()?))
        }

        fn at(&self, path: &str) -> PathBuf {
            let mut full = self.0.clone();
            full.extend(path.split('/').filter(|name| !name.is_empty()));
            full
        }
    }

    impl Place for Folder {
        fn free(&self) -> io::Result<Option<u64>> {
            free(&self.0).map(Some)
        }

        fn rules(&self) -> io::Result<Rules> {
            if cfg!(windows) {
                return Ok(Rules { strict: true, fold: true });
            }
            // A stick or a share has rules of its own, whatever the system: ask with an empty file.
            let name = format!(".buckyos-{}", ulid::Ulid::new().to_string().to_lowercase());
            let odd = format!("{name}:?");
            let strict = match self.make_file(&odd) {
                Ok(()) => false,
                Err(_) => {
                    self.make_file(&name)?;
                    true
                }
            };
            let made = if strict { name } else { odd };
            // Not by looking for it: the iOS simulator finds names by case where it does not keep them apart.
            let other = made.to_uppercase();
            let fold = match self.make_file(&other) {
                Ok(()) => self.remove(&other).map(|()| false),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(true),
                Err(error) => Err(error),
            };
            self.remove(&made)?;
            Ok(Rules { strict, fold: fold? })
        }

        fn exists(&self, path: &str) -> io::Result<bool> {
            match self.at(path).symlink_metadata() {
                Ok(_) => Ok(true),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(error),
            }
        }

        fn make_folder(&self, path: &str) -> io::Result<()> {
            std::fs::create_dir(self.at(path))
        }

        fn make_file(&self, path: &str) -> io::Result<()> {
            OpenOptions::new().write(true).create_new(true).open(self.at(path)).map(drop)
        }

        fn open(&self, path: &str, keep: bool) -> io::Result<File> {
            let mut file = OpenOptions::new().write(true).create(true).truncate(!keep).open(self.at(path))?;
            io::Seek::seek(&mut file, io::SeekFrom::End(0))?;
            Ok(file)
        }

        fn set_folder_time(&self, path: &str, time: SystemTime) -> io::Result<()> {
            #[cfg(windows)]
            let folder = {
                use std::os::windows::fs::OpenOptionsExt;
                const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
                const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
                OpenOptions::new().access_mode(FILE_WRITE_ATTRIBUTES).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(self.at(path))?
            };
            #[cfg(not(windows))]
            let folder = File::open(self.at(path))?;
            folder.set_modified(time)
        }

        fn rename(&self, from: &str, to: &str) -> io::Result<()> {
            rename(&self.at(from), &self.at(to))
        }

        fn remove(&self, path: &str) -> io::Result<()> {
            let full = self.at(path);
            let mut tries = 0;
            loop {
                let removed = match full.symlink_metadata() {
                    Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(&full),
                    Ok(_) => std::fs::remove_file(&full),
                    Err(error) => Err(error),
                };
                match removed {
                    Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                    Err(_) if tries < REMOVE_TRIES => {
                        tries += 1;
                        std::thread::sleep(Duration::from_millis(100 * tries));
                    }
                    other => return other,
                }
            }
        }
    }

    #[cfg(unix)]
    fn c_path(path: &Path) -> io::Result<std::ffi::CString> {
        use std::os::unix::ffi::OsStrExt;
        std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput.into())
    }

    #[cfg(unix)]
    #[allow(clippy::unnecessary_cast)] // the sizes of the fields differ between systems
    fn free(path: &Path) -> io::Result<u64> {
        let path = c_path(path)?;
        let mut about = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        // SAFETY: `path` ends with a NUL; `about` is only read once the call has filled it.
        let about = unsafe {
            if libc::statvfs(path.as_ptr(), about.as_mut_ptr()) != 0 {
                return Err(io::Error::last_os_error());
            }
            about.assume_init()
        };
        Ok(about.f_bavail as u64 * about.f_frsize as u64)
    }

    #[cfg(windows)]
    fn free(path: &Path) -> io::Result<u64> {
        use windows::core::HSTRING;
        let mut free = 0;
        // SAFETY: the string and the number live through the call.
        unsafe { windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(&HSTRING::from(path.as_os_str()), Some(&mut free), None, None) }
            .map_err(system_error)?;
        Ok(free)
    }

    /// The error of the system itself, which std knows the kind of.
    #[cfg(windows)]
    fn system_error(error: windows::core::Error) -> io::Error {
        io::Error::from_raw_os_error(error.code().0 & 0xffff)
    }

    #[cfg(unix)]
    fn rename(from: &Path, to: &Path) -> io::Result<()> {
        let (c_from, c_to) = (c_path(from)?, c_path(to)?);
        // SAFETY: both paths end with a NUL and live through the call.
        #[cfg(target_os = "linux")]
        let result = unsafe { libc::renameat2(libc::AT_FDCWD, c_from.as_ptr(), libc::AT_FDCWD, c_to.as_ptr(), libc::RENAME_NOREPLACE) };
        // SAFETY: as above.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        let result = unsafe { libc::renamex_np(c_from.as_ptr(), c_to.as_ptr(), libc::RENAME_EXCL) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        // Some file systems (exFAT, shares) cannot refuse by themselves.
        if !matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP | libc::ENOSYS)) {
            return Err(error);
        }
        if to.symlink_metadata().is_ok() {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        std::fs::rename(from, to)
    }

    #[cfg(windows)]
    fn rename(from: &Path, to: &Path) -> io::Result<()> {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};
        // SAFETY: both strings live through the call. `std::fs::rename` would replace a file.
        unsafe { MoveFileExW(&HSTRING::from(from.as_os_str()), &HSTRING::from(to.as_os_str()), MOVE_FILE_FLAGS(0)) }.map_err(system_error)
    }

    #[cfg(test)]
    mod tests {
        use crate::download::tests::Temporary;
        use super::*;
        use std::io::Write;

        #[test]
        fn nothing_that_is_there_is_replaced() {
            let folder = Temporary::new();
            let place = Folder::new(&folder.0).unwrap();
            assert!(place.free().unwrap().unwrap() > 0);
            for name in ["a.txt", "a.txt.part"] {
                place.make_file(name).unwrap();
            }
            std::fs::write(folder.0.join("a.txt"), "old").unwrap();
            place.make_folder("docs.part").unwrap();
            place.make_folder("docs").unwrap();
            for (from, to) in [("a.txt.part", "a.txt"), ("docs.part", "docs"), ("a.txt.part", "docs"), ("docs.part", "a.txt")] {
                assert_eq!(place.rename(from, to).unwrap_err().kind(), io::ErrorKind::AlreadyExists, "{from} {to}");
            }
            assert_eq!(place.make_file("a.txt").unwrap_err().kind(), io::ErrorKind::AlreadyExists);
            assert_eq!(place.make_folder("a.txt").unwrap_err().kind(), io::ErrorKind::AlreadyExists);
            assert_eq!(std::fs::read(folder.0.join("a.txt")).unwrap(), b"old");
            place.rename("a.txt.part", "b.txt").unwrap();
            place.rename("docs.part", "docs (2)").unwrap();
            assert!(place.exists("docs (2)").unwrap() && !place.exists("docs.part").unwrap());
        }

        #[test]
        fn files_go_on_and_folders_keep_their_time() {
            let folder = Temporary::new();
            let place = Folder::new(&folder.0).unwrap();
            place.make_folder("d").unwrap();
            place.open("d/f", false).unwrap().write_all(b"one").unwrap();
            place.open("d/f", true).unwrap().write_all(b"two").unwrap();
            assert_eq!(std::fs::read(folder.0.join("d/f")).unwrap(), b"onetwo");
            place.open("d/f", false).unwrap();
            assert_eq!(std::fs::read(folder.0.join("d/f")).unwrap(), b"");
            for seconds in [1_600_000_000, -86_400] {
                place.set_folder_time("d", time(seconds)).unwrap();
                assert_eq!(folder.0.join("d").metadata().unwrap().modified().unwrap(), time(seconds));
            }
            place.remove("d").unwrap();
            place.remove("d").unwrap();
            assert!(!place.exists("d").unwrap());
        }

        #[test]
        fn the_rules_are_those_of_the_folder() {
            let folder = Temporary::new();
            let rules = Folder::new(&folder.0).unwrap().rules().unwrap();
            assert_eq!(rules.strict, cfg!(windows));
            #[cfg(target_os = "linux")]
            assert!(!rules.fold);
            assert_eq!(std::fs::read_dir(&folder.0).unwrap().count(), 0);
        }

        #[test]
        fn paths_may_be_longer_than_windows_likes() {
            let folder = Temporary::new();
            let place = Folder::new(&folder.0).unwrap();
            let mut path = "x".repeat(100);
            place.make_folder(&path).unwrap();
            for _ in 0..4 {
                path = format!("{path}/{}", "y".repeat(100));
                place.make_folder(&path).unwrap();
            }
            place.open(&format!("{path}/file"), false).unwrap().write_all(b"deep").unwrap();
            place.rename(&"x".repeat(100), "short").unwrap();
            place.remove("short").unwrap();
        }
    }
}
