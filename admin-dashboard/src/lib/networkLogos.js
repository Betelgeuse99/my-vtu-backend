import mtnLogo from '../assets/logos/mtn.png'
import airtelLogo from '../assets/logos/airtel.png'
import gloLogo from '../assets/logos/glo.png'
import nineMobileLogo from '../assets/logos/9mobile.png'

// Canonical network logos shared by the whole admin dashboard. These are the
// same images used by the Android app and web app so MTN / Airtel / Glo /
// 9mobile look identical everywhere (airtime, data and transaction history).
export const NETWORK_LOGOS = {
  1: mtnLogo,
  2: airtelLogo,
  3: gloLogo,
  4: nineMobileLogo,
}

export const NETWORK_LOGO_BY_NAME = {
  MTN: mtnLogo,
  AIRTEL: airtelLogo,
  GLO: gloLogo,
  '9MOBILE': nineMobileLogo,
}
