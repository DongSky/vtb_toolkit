//! Disk free-space probing — the safety net that keeps unattended
//! recording from filling the disk and corrupting the recording (or the
//! whole machine's ability to function).

use std::path::Path;

/// Default minimum free space before the supervisor stops recording: 2 GiB.
pub const DEFAULT_MIN_FREE: u64 = 2 * 1024 * 1024 * 1024;

/// Free bytes available to unprivileged processes on the filesystem
/// containing `path`.
#[cfg(unix)]
pub fn free_space(path: &Path) -> std::io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;

    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // f_bavail = blocks available to unprivileged users (respects the
    // reserved-root quota, unlike f_bfree); f_frsize = fragment size.
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

/// Query available space for the current Windows user, including quota limits.
#[cfg(windows)]
pub fn free_space(path: &Path) -> std::io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path contains NUL",
        ));
    }
    let wide: Vec<u16> = wide.into_iter().chain(std::iter::once(0)).collect();
    let mut available = 0u64;
    // SAFETY: path is NUL-terminated UTF-16; the output pointer is valid for this call.
    let result = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(available)
    }
}

#[cfg(not(any(unix, windows)))]
pub fn free_space(_path: &Path) -> std::io::Result<u64> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "disk space probing is unavailable",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_space_reports_nonzero_for_tempdir() {
        let dir = tempfile::tempdir().unwrap();
        let free = free_space(dir.path()).expect("statvfs must succeed");
        assert!(free > 0, "tempdir filesystem should have free space");
        assert_ne!(
            free,
            u64::MAX,
            "must query the actual disk, not return a sentinel"
        );
    }

    #[test]
    fn nonexistent_path_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(free_space(&dir.path().join("missing")).is_err());
    }
}
