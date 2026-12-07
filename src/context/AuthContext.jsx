import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import { api, getAuthToken, getAuthUser, clearAuthSession } from '../lib/api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => getAuthUser())
  const [token, setToken] = useState(() => getAuthToken())
  const [loading, setLoading] = useState(
    Boolean(getAuthToken()) || (typeof window !== 'undefined' && window.location.hash.includes('access_token='))
  )
  const [activeTimerTask, setActiveTimerTask] = useState(null)

  const refreshProfile = useCallback(async () => {
    // 1. Handle OAuth callback fragment (#access_token=...&refresh_token=...)
    if (typeof window !== 'undefined' && window.location.hash.includes('access_token=')) {
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''))
      const accessToken = hashParams.get('access_token')
      const refreshToken = hashParams.get('refresh_token') || ''
      if (accessToken) {
        try {
          const res = await api.oauthExchangeSession(accessToken, refreshToken)
          if (res?.access_token && res?.user) {
            setToken(res.access_token)
            setUser(res.user)
          }
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
          setLoading(false)
          return
        } catch {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
        }
      }
    }

    if (!getAuthToken()) {
      setLoading(false)
      return
    }
    try {
      const res = await api.me()
      if (res?.user) {
        setUser(res.user)
        localStorage.setItem('chrona_auth_user_v1', JSON.stringify(res.user))
      }
    } catch {
      clearAuthSession()
      setToken('')
      setUser(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refreshProfile()
  }, [refreshProfile])

  const login = async (email, password) => {
    const res = await api.login(email, password)
    setToken(res.access_token)
    setUser(res.user)
    return res
  }

  const signup = async (email, password, fullName) => {
    const res = await api.signup(email, password, fullName)
    setToken(res.access_token)
    setUser(res.user)
    return res
  }

  const guestLogin = async (displayName = '') => {
    const res = await api.guestLogin(displayName)
    setToken(res.access_token)
    setUser(res.user)
    return res
  }

  const demoLogin = async () => {
    const res = await api.demoLogin()
    setToken(res.access_token)
    setUser(res.user)
    return res
  }

  const startOAuth = async (provider) => {
    const res = await api.oauthUrl(provider, window.location.origin)
    if (res?.url) {
      window.location.href = res.url
      return res
    }
    throw new Error(res?.detail || `Could not start ${provider} login`)
  }

  const logout = async () => {
    await api.logout()
    setToken('')
    setUser(null)
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        isAuthenticated: Boolean(token && user?.id),
        login,
        signup,
        guestLogin,
        demoLogin,
        startOAuth,
        logout,
        refreshProfile,
        activeTimerTask,
        setActiveTimerTask,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
