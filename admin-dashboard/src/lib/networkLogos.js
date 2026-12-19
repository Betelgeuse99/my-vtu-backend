import mtnLogo from '../assets/logos/mtn.png'
import airtelLogo from '../assets/logos/airtel.png'
import gloLogo from '../assets/logos/glo.png'
import nineMobileLogo from '../assets/logos/9mobile.png'

import gotvLogo from '../assets/logos/gotv.png'
import dstvLogo from '../assets/logos/dstv.png'
import startimesLogo from '../assets/logos/startimes.png'
import showmaxLogo from '../assets/logos/showmax.png'

import abaLogo from '../assets/logos/aba-electric.jpg'
import abujaLogo from '../assets/logos/abuja-electric.png'
import beninLogo from '../assets/logos/benin-electric.png'
import ekoLogo from '../assets/logos/eko-electric.png'
import enuguLogo from '../assets/logos/enugu-electric.png'
import ibadanLogo from '../assets/logos/ibadan-electric.png'
import ikejaLogo from '../assets/logos/ikeja-electric.png'
import josLogo from '../assets/logos/jos-electric.png'
import kadunaLogo from '../assets/logos/kaduna-electric.png'
import kanoLogo from '../assets/logos/kano-electric.png'
import portharcourtLogo from '../assets/logos/portharcourt-electric.png'
import yolaLogo from '../assets/logos/yola-electric.png'

// Canonical logos shared by the whole admin dashboard. These are the exact
// same images used by the Android app and web app so telecom networks, cable
// providers and electricity DisCos look identical everywhere.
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
  GOTV: gotvLogo,
  DSTV: dstvLogo,
  STARTIMES: startimesLogo,
  SHOWMAX: showmaxLogo,
}

const DISCO_LOGOS = [
  ['abaelectric', abaLogo],
  ['abapower', abaLogo],
  ['abuja', abujaLogo],
  ['benin', beninLogo],
  ['eko', ekoLogo],
  ['enugu', enuguLogo],
  ['ibadan', ibadanLogo],
  ['ikeja', ikejaLogo],
  ['jos', josLogo],
  ['kaduna', kadunaLogo],
  ['kano', kanoLogo],
  ['portharcourt', portharcourtLogo],
  ['yola', yolaLogo],
]

const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '')

export function discoLogo(value) {
  const key = norm(value)
  if (!key) return null
  const direct = DISCO_LOGOS.find(([name]) => key === name)
  if (direct) return direct[1]
  const partial = DISCO_LOGOS.find(([name]) => key.startsWith(name) || key.includes(name))
  return partial ? partial[1] : null
}

export function logoForCarrier(carrier) {
  if (!carrier) return null
  if (NETWORK_LOGO_BY_NAME[carrier]) return NETWORK_LOGO_BY_NAME[carrier]
  const key = String(carrier).toUpperCase()
  if (key.includes('ELECTRIC') || key.includes('POWER')) return discoLogo(carrier)
  return null
}
