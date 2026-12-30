// Windows credentials stay on this computer under the current user's DPAPI key.
// Never fall back to plaintext on a failed read or write.
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

pub fn protect(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    transform(bytes, true)
}

pub fn unprotect(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    transform(bytes, false)
}

fn transform(mut bytes: Vec<u8>, protect: bool) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Err("本地密钥文件为空".into());
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into().map_err(|_| "本地密钥文件过大")?,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input references the live Vec for this synchronous call. Both APIs
    // allocate output on success and require the caller to release it via LocalFree.
    let success = unsafe {
        if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if success == 0 {
        return Err(format!(
            "Windows DPAPI: {}",
            std::io::Error::last_os_error()
        ));
    }
    if output.pbData.is_null() {
        return Err("Windows DPAPI 未返回数据".into());
    }
    // SAFETY: the successful call supplied this buffer and its byte count.
    unsafe {
        let data = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let result = data.to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_damaged_store() {
        assert!(super::unprotect(Vec::new()).is_err());
        assert!(super::unprotect(b"invalid store".to_vec()).is_err());
    }
}
