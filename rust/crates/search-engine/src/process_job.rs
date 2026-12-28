//! Holds a program and everything it starts in one Windows job object, so that all of them end together.
//! Elsewhere a process group does this and nothing is held. A held job has a number of its own, because Windows gives
//! the id of an ended program to another one.

#[cfg(windows)]
mod job {
    use std::collections::BTreeMap;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Mutex, MutexGuard, PoisonError};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation, SetInformationJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    static JOBS: Mutex<BTreeMap<u32, OwnedHandle>> = Mutex::new(BTreeMap::new());
    static NEXT: AtomicU32 = AtomicU32::new(1);

    fn jobs() -> MutexGuard<'static, BTreeMap<u32, OwnedHandle>> {
        JOBS.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The number of the new job, or 0 when the program cannot be held.
    pub fn hold(pid: u32) -> u32 {
        // SAFETY: no name and no security attributes are allowed; a null result is checked before it is owned.
        let job = unsafe {
            let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if raw.is_null() {
                return 0;
            }
            OwnedHandle::from_raw_handle(raw)
        };
        // SAFETY: the struct is plain numbers, for which zero is valid, and its real size is passed along.
        let is_limited = unsafe {
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            // A program that asks to leave the job may do so, because otherwise Windows would not start it at all.
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) != 0
        };
        if !is_limited {
            return 0;
        }
        // SAFETY: a null result is checked before it is owned, and both handles are open during the last call.
        let is_held = unsafe {
            let raw = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if raw.is_null() {
                return 0;
            }
            let process = OwnedHandle::from_raw_handle(raw);
            AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) != 0
        };
        if !is_held {
            return 0;
        }
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        jobs().insert(number, job);
        number
    }

    pub fn end(number: u32) -> bool {
        // Closing the only handle of the job ends everything in it.
        jobs().remove(&number).is_some()
    }
}

#[cfg(not(windows))]
mod job {
    pub fn hold(_pid: u32) -> u32 {
        0
    }

    pub fn end(_number: u32) -> bool {
        false
    }
}

pub use job::{end, hold};

#[cfg(all(test, windows))]
mod tests {
    use super::{end, hold};
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    /// Ends a held program when it goes out of scope, so an assertion that fails early leaves no ping running.
    struct Held {
        child: Child,
        number: u32,
    }

    impl Held {
        fn start() -> Self {
            let child = Command::new("ping")
                .args(["-n", "60", "127.0.0.1"])
                .stdout(Stdio::null())
                .spawn()
                .expect("ping starts");
            let number = hold(child.id());
            Self { child, number }
        }
    }

    impl Drop for Held {
        fn drop(&mut self) {
            if self.number != 0 {
                let _ = end(self.number);
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[test]
    fn a_held_program_ends_with_its_job_and_no_other() {
        let mut first = Held::start();
        let mut second = Held::start();
        let (one, two) = (first.number, second.number);
        assert!(one != 0 && two != 0 && one != two);
        assert!(first.child.try_wait().expect("state").is_none());
        let started = Instant::now();
        assert!(end(one));
        first.child.wait().expect("ping ends");
        assert!(started.elapsed() < Duration::from_secs(20));
        assert!(!end(one), "it is held only once");
        assert_eq!(
            hold(first.child.id()),
            0,
            "a program that ended cannot be held"
        );
        assert!(second.child.try_wait().expect("state").is_none());
        assert!(end(two));
        second.child.wait().expect("ping ends");
    }
}
