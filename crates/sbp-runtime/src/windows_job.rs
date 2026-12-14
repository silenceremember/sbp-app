//! Closing the application's non-inheritable job handle also kills its engine descendants.
//! https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects
use std::{ffi::c_void, ptr};
#[repr(C)]
#[derive(Default)]
struct BasicLimits {
    process_time: i64,
    job_time: i64,
    flags: u32,
    minimum_working_set: usize,
    maximum_working_set: usize,
    active_processes: u32,
    affinity: usize,
    priority: u32,
    scheduling: u32,
}
#[repr(C)]
#[derive(Default)]
struct ExtendedLimits {
    basic: BasicLimits,
    io_counters: [u64; 6],
    process_memory: usize,
    job_memory: usize,
    peak_process_memory: usize,
    peak_job_memory: usize,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
    fn SetInformationJobObject(
        job: *mut c_void,
        class: u32,
        information: *const c_void,
        size: u32,
    ) -> i32;
    fn OpenProcess(access: u32, inherit: i32, id: u32) -> *mut c_void;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
}
pub struct Job(usize);
impl Job {
    pub fn attach(pid: u32) -> Result<Self, &'static str> {
        unsafe {
            let job = CreateJobObjectW(ptr::null_mut(), ptr::null());
            if job.is_null() {
                return Err("engine_job_failed");
            }
            let owned = Self(job as usize);
            let mut limits = ExtendedLimits::default();
            limits.basic.flags = 0x2000;
            if SetInformationJobObject(
                job,
                9,
                &limits as *const _ as *const _,
                std::mem::size_of::<ExtendedLimits>() as u32,
            ) == 0
            {
                return Err("engine_job_failed");
            }
            let process = OpenProcess(0x0101, 0, pid);
            if process.is_null() {
                return Err("engine_job_failed");
            }
            let ok = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if ok == 0 {
                return Err("engine_job_failed");
            }
            Ok(owned)
        }
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0 as *mut c_void);
        }
    }
}
