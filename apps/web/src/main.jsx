import React from "react";
import { createRoot } from "react-dom/client";
import { Amplify } from "aws-amplify";
import { Authenticator } from "@aws-amplify/ui-react";
import "@aws-amplify/ui-react/styles.css";
import "./style.css";
import App from "./App.jsx";

const poolId = import.meta.env.VITE_COGNITO_USER_POOL_ID;
const clientId = import.meta.env.VITE_COGNITO_CLIENT_ID;
const region = import.meta.env.VITE_AWS_REGION || "us-east-1";
if (poolId && clientId) Amplify.configure({ Auth: { Cognito: { userPoolId: poolId, userPoolClientId: clientId, loginWith: { email: true } } } });

function Root() {
  if (!poolId || !clientId) return <App user={null} signOut={() => {}} authReady={false} />;
  return <Authenticator>{({ user, signOut }) => <App user={user} signOut={signOut} authReady />}</Authenticator>;
}
createRoot(document.getElementById("root")).render(<Root />);
