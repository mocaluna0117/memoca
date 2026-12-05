//! device_unlock.rs on a Mac: Touch ID (or the Mac's password, if Touch ID
//! will not do), asked by the app through LocalAuthentication, and a secret
//! of 32 random bytes sealed to a key of the Mac's Secure Enclave (0.4.24).
//!
//! The key never leaves the enclave, and the enclave uses it only for the
//! person, as the Touch ID just asked shows (its access control: the
//! person present). What is kept of it is a reference only this Mac's
//! enclave can use, in a file of the app's beside the secret sealed to it:
//! no keychain item, so no keychain question after an update either. An app
//! not signed by Apple cannot have a key kept in the keychain's own store
//! (that needs a team ID); this one is not kept there, and needs none.
//!
//! Up to 0.4.23 the secret was in the login keychain. Found there, it is
//! sealed to the enclave the same, for the vault's copy to open as before,
//! and the keychain's let go of if the system lets this build (it may not:
//! the item is the build's that made it). A new secret, the next time the
//! person sets Touch ID up, is the enclave's alone. Where the enclave will
//! not do, the keychain is used, as before.

use block2::RcBlock;
use core_foundation::base::{CFType, TCFType};
use core_foundation::data::CFData;
use core_foundation::dictionary::CFDictionary;
use core_foundation::error::CFError;
use core_foundation::string::CFString;
use objc2::rc::Retained;
use objc2::runtime::Bool;
use objc2_foundation::{NSError, NSString};
use objc2_local_authentication::{LAContext, LAPolicy};
use security_framework::access_control::{ProtectionMode, SecAccessControl};
use security_framework::key::{Algorithm, GenerateKeyOptions, KeyType, SecKey, Token};
use security_framework::os::macos::keychain::SecKeychain;
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use security_framework_sys::access_control::{
    kSecAccessControlPrivateKeyUsage, kSecAccessControlUserPresence,
};
use security_framework_sys::item::{
    kSecAttrKeyClass, kSecAttrKeyClassPrivate, kSecAttrKeyType, kSecAttrKeyTypeECSECPrimeRandom,
    kSecAttrTokenID, kSecAttrTokenIDSecureEnclave, kSecUseAuthenticationContext,
};
use std::path::Path;
use std::sync::{mpsc, Mutex};

/// The keychain item the secret was kept in up to 0.4.23.
pub const SERVICE: &str = "io.github.mocaluna0117.memoca.vault-unlock";
const ACCOUNT: &str = "secret";
/// LAErrorUserCancel, LAErrorAppCancel, LAErrorSystemCancel.
const CANCELLED: [isize; 3] = [-2, -9, -4];
/// What the secret is sealed with: to the key's public half, opened by the
/// key alone (ECIES, P-256, AES-GCM).
const SEALING: Algorithm = Algorithm::ECIESEncryptionCofactorVariableIVX963SHA256AESGCM;
/// errSecItemNotFound.
const NOT_FOUND: i32 = -25300;

/// One at a time: the quick note's window and Memoca's own may each ask,
/// and both read and write the one file.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

pub fn kind() -> Option<&'static str> {
    let context = unsafe { LAContext::new() };
    unsafe { context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics) }
        .ok()
        .map(|_| "touchId")
}

/// The computer's secret, once the person has proved themselves: made the
/// first time (`create`), and the same ever after, but one found in the
/// keychain, which `create` replaces with one of the enclave's alone.
/// `kept` is the file of the app's the sealed secret is kept in; `service`
/// the keychain item of before.
pub fn secret(create: bool, kept: Option<&Path>, service: &str) -> Result<Vec<u8>, String> {
    let _one = ONE_AT_A_TIME
        .lock()
        .unwrap_or_else(|held| held.into_inner());
    let context = prove()?;
    if let Some(kept) = kept {
        if let Some(sealed) = Sealed::read(kept) {
            match sealed.open(&context) {
                Ok(secret) if !(create && sealed.from_keychain) => return Ok(secret),
                // Set up again: a new secret, of the enclave's alone.
                Ok(_) => {}
                // Said no, or not let: so it stays, not a reason to ask the
                // keychain, nor to make the file again.
                Err(Unsealed::Refused(error)) => return Err(error),
                Err(Unsealed::Broken(error)) => {
                    eprintln!("Memoca: the vault secret's file did not open: {error}");
                }
            }
        }
    }
    if !create {
        let secret = match get_generic_password(service, ACCOUNT) {
            Ok(secret) if secret.len() == 32 => secret,
            _ => return Err("no-secret".into()),
        };
        if let Some(kept) = kept {
            if let Err(error) = keep(&secret, true, kept, &context, service) {
                eprintln!("Memoca: the vault secret stays in the keychain: {error}");
            }
        }
        return Ok(secret);
    }
    let mut secret = vec![0u8; 32];
    getrandom::fill(&mut secret).map_err(|error| error.to_string())?;
    let kept_sealed = match kept {
        Some(kept) => keep(&secret, false, kept, &context, service),
        None => Err("no place for the file".into()),
    };
    if let Err(error) = kept_sealed {
        eprintln!("Memoca: the vault secret goes in the keychain: {error}");
        set_generic_password(service, ACCOUNT, &secret).map_err(|error| error.to_string())?;
    }
    Ok(secret)
}

/// Touch ID, or the Mac's password if Touch ID will not do: the context
/// that asked, which then opens the enclave's key with no second asking.
fn prove() -> Result<Retained<LAContext>, String> {
    let context = unsafe { LAContext::new() };
    let (tx, rx) = mpsc::channel();
    let reply = RcBlock::new(move |ok: Bool, error: *mut NSError| {
        let outcome = if ok.as_bool() {
            Ok(())
        } else {
            // SAFETY: the error LocalAuthentication hands over, if any, for this call.
            let code = unsafe { error.as_ref() }.map(|error| error.code());
            Err(match code {
                Some(code) => refused(code),
                None => "touch-id-failed".to_string(),
            })
        };
        let _ = tx.send(outcome);
    });
    let reason = NSString::from_str("金庫を開く");
    unsafe {
        context.evaluatePolicy_localizedReason_reply(
            LAPolicy::DeviceOwnerAuthentication,
            &reason,
            &reply,
        )
    };
    rx.recv().map_err(|error| error.to_string())??;
    Ok(context)
}

/// The page's word for LocalAuthentication's error.
fn refused(code: isize) -> String {
    if CANCELLED.contains(&code) {
        "cancelled".to_string()
    } else {
        format!("touch-id-failed ({code})")
    }
}

/// Seals the secret to a new key of the enclave's and keeps both in `kept`:
/// written beside it first, read back from there and opened, and only then
/// put in its place, and the keychain's copy let go of.
fn keep(
    secret: &[u8],
    from_keychain: bool,
    kept: &Path,
    context: &LAContext,
    service: &str,
) -> Result<(), String> {
    let sealed = Sealed::seal(secret, from_keychain)?;
    let beside = kept.with_extension("new");
    let checked = sealed.write(&beside).and_then(|()| {
        let read = Sealed::read(&beside).ok_or("not read back")?;
        match read.open(context) {
            Ok(opened) if opened == secret => Ok(()),
            Ok(_) => Err("read back, another secret".to_string()),
            Err(Unsealed::Refused(error) | Unsealed::Broken(error)) => Err(error),
        }
    });
    if let Err(error) =
        checked.and_then(|()| std::fs::rename(&beside, kept).map_err(|error| error.to_string()))
    {
        let _ = std::fs::remove_file(&beside);
        return Err(error);
    }
    forget_keychain(service);
    Ok(())
}

/// Removes the secret's keychain item of before, asking nothing: the
/// system may refuse a build other than the one that made it.
fn forget_keychain(service: &str) {
    let quiet = SecKeychain::disable_user_interaction();
    let outcome = delete_generic_password(service, ACCOUNT);
    drop(quiet);
    match outcome {
        Ok(()) => eprintln!("Memoca: the keychain's copy of the vault secret removed"),
        Err(error) if error.code() == NOT_FOUND => {}
        Err(error) => eprintln!(
            "Memoca: the keychain's copy of the vault secret kept ({})",
            error.code()
        ),
    }
}

/// Why the sealed secret did not open.
enum Unsealed {
    /// The person said no, or was not let: the page's word for it.
    Refused(String),
    /// The file or the key no good (another Mac's, say).
    Broken(String),
}

/// The secret sealed to a key of the enclave's, as kept.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sealed {
    version: u32,
    /// The enclave's reference to the key (its token object): of use to
    /// this Mac's enclave only.
    key: String,
    /// The secret, sealed to the key's public half.
    sealed: String,
    /// The secret was the keychain's, up to 0.4.23.
    from_keychain: bool,
}

impl Sealed {
    fn seal(secret: &[u8], from_keychain: bool) -> Result<Self, String> {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;
        let access = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
            kSecAccessControlPrivateKeyUsage | kSecAccessControlUserPresence,
        )
        .map_err(|error| error.to_string())?;
        let mut options = GenerateKeyOptions::default();
        options
            .set_key_type(KeyType::ec_sec_prime_random())
            .set_size_in_bits(256)
            .set_token(Token::SecureEnclave)
            .set_access_control(access);
        // Not kept in the keychain (no place given): the reference is ours to keep.
        let key = SecKey::new(&options).map_err(|error| describe(&error))?;
        let reference = key
            .attributes()
            .find(CFString::from_static_string("toid").as_CFTypeRef())
            // SAFETY: the attributes' value for the token object, a CFData.
            .map(|value| unsafe { CFData::wrap_under_get_rule(value.cast()) }.to_vec())
            .ok_or("no reference to the key")?;
        let public = key.public_key().ok_or("no public key")?;
        let sealed = public
            .encrypt_data(SEALING, secret)
            .map_err(|error| describe(&error))?;
        Ok(Self {
            version: 1,
            key: STANDARD.encode(reference),
            sealed: STANDARD.encode(sealed),
            from_keychain,
        })
    }

    /// Opens the secret with the context Touch ID was just asked by.
    fn open(&self, context: &LAContext) -> Result<Vec<u8>, Unsealed> {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;
        let broken = |error: String| Unsealed::Broken(error);
        let reference = STANDARD
            .decode(&self.key)
            .map_err(|error| broken(error.to_string()))?;
        let sealed = STANDARD
            .decode(&self.sealed)
            .map_err(|error| broken(error.to_string()))?;
        let reference = CFData::from_buffer(&reference);
        // SAFETY: the system's own constants, and the context, an object
        // CFRetain takes as any other, held by the dictionary while it lives.
        let attributes = unsafe {
            CFDictionary::<CFString, CFType>::from_CFType_pairs(&[
                (
                    CFString::wrap_under_get_rule(kSecAttrKeyType),
                    CFString::wrap_under_get_rule(kSecAttrKeyTypeECSECPrimeRandom).as_CFType(),
                ),
                (
                    CFString::wrap_under_get_rule(kSecAttrKeyClass),
                    CFString::wrap_under_get_rule(kSecAttrKeyClassPrivate).as_CFType(),
                ),
                (
                    CFString::wrap_under_get_rule(kSecAttrTokenID),
                    CFString::wrap_under_get_rule(kSecAttrTokenIDSecureEnclave).as_CFType(),
                ),
                // Without it, a new key is made, not this one found.
                (CFString::from_static_string("toid"), reference.as_CFType()),
                (
                    CFString::wrap_under_get_rule(kSecUseAuthenticationContext),
                    CFType::wrap_under_get_rule(
                        (context as *const LAContext).cast::<std::ffi::c_void>(),
                    ),
                ),
            ])
        };
        let mut error = std::ptr::null_mut();
        // SAFETY: a CFData and a CFDictionary of ours, alive for the call;
        // the key handed over owned, the error too.
        let key = unsafe {
            security_framework_sys::key::SecKeyCreateWithData(
                reference.as_concrete_TypeRef(),
                attributes.as_concrete_TypeRef(),
                &mut error,
            )
        };
        if key.is_null() {
            let error =
                (!error.is_null()).then(|| unsafe { CFError::wrap_under_create_rule(error) });
            return Err(broken(
                error.map_or("no key".into(), |error| describe(&error)),
            ));
        }
        let key = unsafe { SecKey::wrap_under_create_rule(key) };
        key.decrypt_data(SEALING, &sealed).map_err(|error| {
            if error.domain() == "com.apple.LocalAuthentication" {
                Unsealed::Refused(refused(error.code()))
            } else {
                broken(describe(&error))
            }
        })
    }

    fn read(path: &Path) -> Option<Self> {
        let text = std::fs::read(path).ok()?;
        serde_json::from_slice::<Self>(&text)
            .ok()
            .filter(|sealed| sealed.version == 1)
    }

    /// Written for the person alone to read (0600).
    fn write(&self, path: &Path) -> Result<(), String> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
        }
        let text = serde_json::to_vec(self).map_err(|error| error.to_string())?;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|error| error.to_string())?;
        file.write_all(&text).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())
    }
}

fn describe(error: &CFError) -> String {
    format!("{} ({})", error.domain(), error.code())
}
